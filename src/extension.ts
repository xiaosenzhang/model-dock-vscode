import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  consumeJson, consumeSse, DockError, toOpenAiRequest,
  type DockModel, type VsModel,
} from './gateway.js';
import {
  createWorkbuddyLanes,
  toRegisteredWorkbuddyModel,
  type WorkbuddyLane,
  type WorkbuddyCatalogModel,
} from './workbuddy.js';
import {
  createQwenworkLane,
  toRegisteredQwenworkModel,
  formatRate as formatQwenRate,
  type QwenworkLane,
  type QwenworkModel,
} from './qwenwork.js';
import {
  createTraeCnLane,
  toRegisteredTraeCnModel,
  type TraeCnAccountKind,
} from './traecn.js';

const VENDOR = 'safe-model-dock';
/** Per-platform vendors: each gets its own tab/group in the model picker. */
const VENDOR_GROUPS: ReadonlyArray<{ vendor: string; idPrefix?: string }> = [
  { vendor: `${VENDOR}-wb`, idPrefix: 'safe_workbuddy/' },
  { vendor: `${VENDOR}-wbai`, idPrefix: 'safe_workbuddy-global/' },
  { vendor: `${VENDOR}-qwen`, idPrefix: 'safe_qwenwork/' },
  { vendor: `${VENDOR}-trae`, idPrefix: 'safe_trae-cn/' },
];
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

function isCancellation(error: unknown): boolean {
  const e = error as { name?: string; code?: string | number } | undefined;
  return e?.name === 'Canceled' || e?.name === 'AbortError' || e?.code === 'canceled' || e?.code === 20 || e?.code === '20';
}

function explain(error: unknown): string {
  if (error instanceof DockError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

type TokenUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };

/**
 * Emit token usage to Copilot Chat's context-window ring.
 *
 * VS Code's public `LanguageModelChatProvider` API has no usage field, but the
 * Copilot chat wrapper looks for a `LanguageModelDataPart` whose `mimeType` is
 * `usage` and whose bytes are JSON `{prompt_tokens, completion_tokens,
 * total_tokens}` — the same channel the built-in Copilot provider uses. Older
 * `@types/vscode` has no `LanguageModelDataPart`, so we reach it dynamically and
 * silently skip when the runtime (or a non-Copilot consumer) lacks it.
 */
function reportUsage(progress: { report(part: unknown): void }, usage: TokenUsage): void {
  const DataPart = (vscode as unknown as { LanguageModelDataPart?: new (data: Uint8Array, mime: string) => unknown }).LanguageModelDataPart;
  if (!DataPart) return;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(usage));
    progress.report(new DataPart(bytes, 'usage'));
  } catch {
    // Usage reporting is best-effort; never fail a completed response over it.
  }
}

/** Rough token estimate from the request text and the produced output. */
function estimateUsage(messages: readonly any[], outputChars: number): TokenUsage {
  let chars = 0;
  for (const msg of messages) {
    const parts = Array.isArray(msg?.content) ? msg.content : [msg?.content];
    for (const part of parts) {
      if (typeof part === 'string') chars += part.length;
      else if (part && typeof part === 'object') {
        if (typeof part.value === 'string') chars += part.value.length;
        else if (typeof part.name === 'string') chars += part.name.length + JSON.stringify(part.input ?? {}).length;
        else if (typeof part.callId === 'string' && part.content !== undefined) chars += JSON.stringify(part.content).length;
        else if (part.data instanceof Uint8Array) chars += Math.ceil(part.data.length / 3);
      }
    }
  }
  const prompt = Math.max(1, Math.ceil(chars / 3));
  const completion = Math.max(1, Math.ceil(outputChars / 3));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/** This extension only uses the documented VS Code Language Model Chat Provider API. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const modelChanges = new vscode.EventEmitter<void>();
  const out = vscode.window.createOutputChannel('模型坞');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'safeModelDock.check';
  context.subscriptions.push(modelChanges, out, status);

  const log = (line: string): void => out.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);

  // Vendor declarations (languageModelChatProviders) live in package.json and are
  // only re-read when the extension host restarts. If the user updated the
  // extension without restarting, the new vendors may not be registered yet, so
  // offer a one-click restart of the extension host instead of failing silently.
  void maybePromptRestart(context);

  // The extension's own data dir: credentials, saved catalogs and the app
  // version cache all live here. Nothing reads or writes DSH's
  // `.dsh-model-dock` directory, and DSH does not need to be running.
  const dataDir = path.join(context.globalStorageUri.fsPath, 'workbuddy');
  const lanes = createWorkbuddyLanes(dataDir, log);
  const qwenLane = createQwenworkLane(path.join(context.globalStorageUri.fsPath, 'qwenwork'), log);
  const traeLane = createTraeCnLane(path.join(context.globalStorageUri.fsPath, 'traecn'), log);
  context.subscriptions.push({ dispose: () => { void traeLane.close(); } });

  /** A model entry as the VS Code provider needs it (both lane kinds). */
  type ModelEntry = {
    info: VsModel;
    dock: DockModel;
    /** Raw upstream model id sent to the lane's loopback shim. */
    upstreamModelId: string;
    shim: { baseUrl: () => string; token: () => string; ready: Promise<boolean> };
  };

  /** Show every model in every group (the default). Turning it off trims the list. */
  function freeOnly(): boolean {
    return vscode.workspace.getConfiguration('safeModelDock').get<boolean>('freeOnly', false) === true;
  }

  /** Models the user explicitly unchecked in 「选择显示的模型…」. */
  function hiddenModels(): Set<string> {
    const value = vscode.workspace.getConfiguration('safeModelDock').get<unknown>('hiddenModels');
    if (!Array.isArray(value)) return new Set();
    return new Set(value.filter((x): x is string => typeof x === 'string' && x !== ''));
  }
  /** Every model every signed-in lane serves (no trimming). */
  function allCandidateModels(): ModelEntry[] {
    const list: ModelEntry[] = [];
    for (const lane of lanes) {
      for (const row of lane.catalog.current() as WorkbuddyCatalogModel[]) {
        const reg = toRegisteredWorkbuddyModel(lane, row);
        if (reg) list.push({ info: reg.info, dock: reg.dock, upstreamModelId: row.id, shim: lane.shim });
      }
    }
    if (qwenLane.isSignedIn()) {
      for (const row of qwenLane.catalog()) {
        const reg = toRegisteredQwenworkModel(qwenLane, row);
        if (reg) list.push({ info: reg.info, dock: reg.dock, upstreamModelId: row.id, shim: qwenLane.shim });
      }
    }
    if (traeLane.isSignedIn()) {
      for (const row of traeLane.catalog()) {
        const reg = toRegisteredTraeCnModel(traeLane, row);
        if (reg) list.push({ info: reg.info, dock: reg.dock, upstreamModelId: row.id, shim: traeLane.shim });
      }
    }
    return list;
  }

  /**
   * The models the VS Code provider actually lists:
   * 1. Everything from signed-in lanes, except `safeModelDock.hiddenModels`
   *    (so newly published upstream models show up automatically).
   * 2. When `safeModelDock.freeOnly` is on, only free models remain.
   */
  function allModels(): ModelEntry[] {
    const hidden = hiddenModels();
    const onlyFree = freeOnly();
    return allCandidateModels().filter(m => !hidden.has(m.info.id) && (!onlyFree || m.dock.free === true));
  }

  /** Carry an old explicit `enabledModels` whitelist over into `hiddenModels` once. */
  async function migrateLegacyModelFilter(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('safeModelDock');
    const legacyPicked = cfg.get<unknown>('enabledModels');
    const legacyShowPaid = cfg.get<unknown>('showPaidModels');
    const hidden = [...hiddenModels()];
    if (Array.isArray(legacyPicked)) {
      const picked = new Set(legacyPicked.filter((x): x is string => typeof x === 'string' && x !== ''));
      if (picked.size > 0) {
        for (const m of allCandidateModels()) {
          if (!picked.has(m.info.id) && !hidden.includes(m.info.id)) hidden.push(m.info.id);
        }
      }
    }
    if (legacyShowPaid === false) {
      for (const m of allCandidateModels()) {
        if (m.dock.free !== true && !hidden.includes(m.info.id)) hidden.push(m.info.id);
      }
    }
    if (Array.isArray(legacyPicked) || typeof legacyShowPaid === 'boolean') {
      await cfg.update('hiddenModels', hidden, vscode.ConfigurationTarget.Global);
      await cfg.update('enabledModels', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('showPaidModels', undefined, vscode.ConfigurationTarget.Global);
    }
  }

  function renderStatus(): void {
    const count = allModels().length;
    const signedIn = lanes.filter(l => l.catalog.isVisible()).length + (qwenLane.isSignedIn() ? 1 : 0) + (traeLane.isSignedIn() ? 1 : 0);
    const laneTotal = lanes.length + 2;
    if (count > 0) {
      status.text = `$(hubot) 模型坞 ${count}`;
      status.tooltip = `直连：${count} 个模型（${signedIn}/${laneTotal} 条 lane 已登录）。点击查看状态并刷新。`;
      status.show();
    } else if (signedIn === 0) {
      status.text = '$(sign-in) 模型坞未登录';
      status.tooltip = '还没有登录 WorkBuddy / 千问办公 / Trae CN。点击运行「模型坞：登录…」。';
      status.show();
    } else {
      status.text = '$(warning) 模型坞 0';
      status.tooltip = '已登录但目录为空，点击刷新。';
      status.show();
    }
  }

  /** Re-read the sign-in state and refresh the catalogs of signed-in lanes. */
  async function refresh(reason: string, quiet = false): Promise<void> {
    // shim.baseUrl() is only final once the loopback listener is up: the
    // default port may collide between the two lanes and fall back to an
    // ephemeral one. Wait for all before anything reads baseUrl().
    await Promise.all([...lanes.map(l => l.shim.ready), qwenLane.shim.ready, traeLane.shim.ready]);
    for (const lane of lanes) {
      const s = await lane.store.status();
      const signedIn = s.state === 'signed-in';
      lane.catalog.setVisible(signedIn);
      if (!signedIn) continue;
      const ok = await lane.refreshCatalog();
      if (!ok && !quiet) {
        log(`[${lane.displayName}] 目录刷新失败：${lane.catalog.lastError ?? '未知错误'}`);
        if (reason !== 'auto') {
          void vscode.window.showWarningMessage(`模型坞：${lane.displayName} 目录刷新失败：${lane.catalog.lastError ?? ''}`);
        }
      }
    }
    if (qwenLane.isSignedIn()) {
      const ok = await qwenLane.refreshCatalog();
      if (!ok && !quiet) {
        log(`[${qwenLane.displayName}] 目录刷新失败：${qwenLane.catalogState.error ?? '未知错误'}`);
        if (reason !== 'auto') {
          void vscode.window.showWarningMessage(`模型坞：${qwenLane.displayName} 目录刷新失败：${qwenLane.catalogState.error ?? ''}`);
        }
      }
    }
    if (traeLane.isSignedIn()) {
      const ok = await traeLane.refreshCatalog({ force: true });
      if (!ok && !quiet) {
        const error = traeLane.status().catalogError ?? '未知错误';
        log(`[${traeLane.displayName}] 目录刷新失败：${error}`);
        if (reason !== 'auto') {
          void vscode.window.showWarningMessage(`模型坞：${traeLane.displayName} 目录刷新失败：${error}`);
        }
      }
    }
    modelChanges.fire();
    renderStatus();
  }

  function createProvider(idPrefix?: string): vscode.LanguageModelChatProvider {
    return {
    onDidChangeLanguageModelChatInformation: modelChanges.event,

    async provideLanguageModelChatInformation(_options, token) {
      if (token.isCancellationRequested) return [];
      const models = idPrefix === undefined
        ? allModels()
        : allModels().filter(m => m.info.id.startsWith(idPrefix));
      return models.map(m => m.info);
    },

    async provideLanguageModelChatResponse(modelInfo, messages, options, progress, token) {
      const entry = allModels().find(m => m.info.id === modelInfo.id);
      if (!entry) throw new Error('模型坞：找不到这个模型。请运行「模型坞：刷新模型」。');
      const { dock, shim, upstreamModelId } = entry;

      const abort = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; abort.abort(); }, REQUEST_TIMEOUT_MS);
      const onCancel = token.onCancellationRequested(() => abort.abort());
      let sawContent = false;
      try {
        await shim.ready;
        const body = toOpenAiRequest(dock, messages, options, options.toolMode);
        // The shim speaks the upstream's raw model id (the DSH gateway used to
        // strip the <provider>/ prefix before forwarding). Keep our namespaced
        // id for the VS Code picker only.
        body.model = upstreamModelId;
        const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': `Bearer ${shim.token()}`,
            'accept': 'text/event-stream',
          },
          body: JSON.stringify(body),
          signal: abort.signal,
        });
        if (!response.ok) {
          let detail = '';
          try { detail = (await response.text()).slice(0, 2200); } catch { /* empty */ }
          let message = detail;
          try { const d = JSON.parse(detail); message = String(d?.error?.message ?? d?.message ?? detail); } catch { /* plain */ }
          throw new DockError(`模型调用失败（HTTP ${response.status}）${message ? `：${message}` : ''}`, 'upstream');
        }
        const ctype = response.headers.get('content-type')?.toLowerCase() ?? '';
        let usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
        let outputChars = 0;
        const recordUsage = (u: { prompt_tokens: number; completion_tokens: number; total_tokens: number }): void => { usage = u; };
        if (ctype.includes('text/event-stream')) {
          if (!response.body) throw new DockError('模型返回了空响应流。', 'protocol');
          await consumeSse(response.body, {
            text: text => { sawContent = true; outputChars += text.length; progress.report(new vscode.LanguageModelTextPart(text)); },
            tool: call => { sawContent = true; progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, call.arguments)); },
            finish: () => { /* finish_reason is informational for VS Code */ },
            usage: recordUsage,
          });
        } else {
          let doc: any;
          try { doc = await response.json(); } catch { throw new DockError('模型返回的不是有效的 JSON 或 SSE。', 'protocol'); }
          await consumeJson(doc, {
            text: text => { sawContent = true; outputChars += text.length; progress.report(new vscode.LanguageModelTextPart(text)); },
            tool: call => { sawContent = true; progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, call.arguments)); },
            finish: () => { /* informational */ },
            usage: recordUsage,
          });
        }
        if (token.isCancellationRequested || !sawContent) return;
        // Report token usage so Copilot Chat's context-window ring reflects the
        // real conversation size. VS Code's public API has no usage field, but
        // the Copilot chat wrapper reads a LanguageModelDataPart whose mimeType
        // is "usage" and whose JSON has {prompt_tokens, completion_tokens,
        // total_tokens} — the same channel the built-in Copilot provider uses.
        reportUsage(progress, usage ?? estimateUsage(messages, outputChars));
      } catch (error) {
        if (token.isCancellationRequested || (isCancellation(error) && !timedOut)) return;
        let failure = error;
        if (timedOut) failure = new DockError('模型请求超过 5 分钟没有完成，已停止等待。请缩短上下文后重试，或换一个模型。', 'upstream');
        const message = explain(failure);
        log(`${entry.info.name}: ${message}`);
        throw new Error(message);
      } finally {
        clearTimeout(timer);
        onCancel.dispose();
        abort.abort(); // release a response body on cancellation/exception too
      }
    },

    async provideTokenCount(model, text) {
      let chars = 0;
      if (typeof text === 'string') chars = text.length;
      else {
        for (const part of text.content) {
          if (part instanceof vscode.LanguageModelTextPart) chars += part.value.length;
          else if (part instanceof vscode.LanguageModelToolResultPart) {
            for (const child of part.content as readonly unknown[]) {
              if (child instanceof vscode.LanguageModelTextPart) chars += child.value.length;
              else if (typeof child === 'object' && child !== null) {
                const dataPart = child as { data?: unknown; mimeType?: unknown };
                if (dataPart.data instanceof Uint8Array) chars += Math.ceil(dataPart.data.length / 3);
              }
            }
          } else if (part instanceof vscode.LanguageModelToolCallPart) chars += JSON.stringify(part.input).length + part.name.length;
          else chars += 100;
        }
      }
      // UTF-16 code units, not bytes or Unicode code points. This is an estimate:
      // there is no model tokenizer exposed by the local gateway.
      return Math.max(1, Math.ceil(chars / 3));
    },
    };
  }

  for (const group of VENDOR_GROUPS) {
    context.subscriptions.push(
      vscode.lm.registerLanguageModelChatProvider(group.vendor, createProvider(group.idPrefix)),
    );
  }

  /** Device-authorization login for one WorkBuddy lane. */
  async function loginLane(lane: WorkbuddyLane): Promise<void> {
    try {
      const attempt = await lane.loginClient.begin(lane.region);
      const open = await vscode.window.showInformationMessage(
        `模型坞：请在浏览器完成 ${lane.displayName} 登录，完成后点「我已登录」。`,
        { modal: false },
        '打开浏览器',
        '我已登录',
      );
      if (open === '打开浏览器') void vscode.env.openExternal(vscode.Uri.parse(attempt.authUrl));

      let done = false;
      for (let i = 0; i < 300 && !done; i++) {
        const outcome = await lane.loginClient.poll({ state: attempt.state, authUrl: attempt.authUrl, region: lane.region }) as any;
        if (outcome.status === 'complete') {
          const { tokens, account } = outcome as {
            tokens: { accessToken: string; refreshToken: string; expiresInSec: number; domain: string };
            account: { uid: string; enterpriseId?: string; nickname?: string };
          };
          const region = tokens.domain === '' ? lane.region : (tokens.domain.endsWith('workbuddy.ai') ? 'global' : 'cn');
          const credential = {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAtMs: Date.now() + (tokens.expiresInSec > 0 ? tokens.expiresInSec * 1000 : 0),
            domain: tokens.domain,
            region,
            uid: account.uid,
            ...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
            ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
            source: 'login',
          };
          await lane.store.save(credential as never);
          lane.catalog.setVisible(true);
          await lane.refreshCatalog();
          modelChanges.fire();
          renderStatus();
          void vscode.window.showInformationMessage(`模型坞：${lane.displayName} 已登录，已加载 ${lane.catalog.current().length} 个模型。`);
          done = true;
          break;
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      if (!done) void vscode.window.showWarningMessage(`模型坞：${lane.displayName} 登录超时。请重试。`);
      lane.loginClient.forget(attempt.state);
    } catch (error) {
      log(`登录失败：${explain(error)}`);
      void vscode.window.showErrorMessage(`模型坞：${lane.displayName} 登录失败：${explain(error)}`);
    }
  }

  async function setupInteractive(): Promise<void> {
    type Choice = { label: string; description?: string; action?: () => Promise<void> };
    const choices: Choice[] = lanes.map(l => ({
      label: l.displayName,
      description: l.region === 'global' ? '国际版' : '国内版',
      action: () => loginLane(l),
    }));
    choices.push({ label: qwenLane.displayName, description: '千问办公（设备授权登录）', action: () => loginQwenwork() });
    choices.push({ label: `${traeLane.displayName}（个人账户）`, description: 'Trae CN 个人版（浏览器授权登录）', action: () => loginTraeCn('personal') });
    choices.push({ label: `${traeLane.displayName}（企业账户）`, description: 'Trae CN 企业版（控制台授权登录）', action: () => loginTraeCn('enterprise') });
    const pick = await vscode.window.showQuickPick(choices, { title: '模型坞：登录' });
    if (!pick) return;
    await pick.action?.();
  }

  /** Device-authorization login for 千问办公 (QwenWork). */
  async function loginQwenwork(): Promise<void> {
    try {
      const { authUrl, poll } = await qwenLane.startLogin();
      const open = await vscode.window.showInformationMessage(
        '模型坞：请在浏览器完成 千问办公 登录，完成后点「我已登录」。',
        { modal: false },
        '打开浏览器',
        '我已登录',
      );
      if (open === '打开浏览器') void vscode.env.openExternal(vscode.Uri.parse(authUrl));
      void poll().then(async (credential) => {
        const ok = await qwenLane.refreshCatalog();
        modelChanges.fire();
        renderStatus();
        const visibleCount = allModels().filter(m => m.info.id.startsWith('safe_qwenwork/')).length;
        const shown = visibleCount === qwenLane.catalog().length
          ? `${visibleCount} 个模型`
          : `${visibleCount} 个模型（完整目录 ${qwenLane.catalog().length} 个，部分已被隐藏，可用「选择显示的模型…」恢复）`;
        void vscode.window.showInformationMessage(
          `模型坞：${qwenLane.displayName} 已登录${credential.user?.name ? `（${credential.user.name}）` : ''}，已加载 ${shown}${ok ? '' : '（目录刷新失败）'}。`,
        );
      }).catch((error: unknown) => {
        log(`千问办公登录失败：${explain(error)}`);
        void vscode.window.showWarningMessage(`模型坞：${qwenLane.displayName} 登录超时或失败：${explain(error)}`);
      });
    } catch (error) {
      log(`千问办公登录发起失败：${explain(error)}`);
      void vscode.window.showErrorMessage(`模型坞：${qwenLane.displayName} 登录失败：${explain(error)}`);
    }
  }


  /** Browser authorization login for Trae CN (loopback callback). */
  async function loginTraeCn(kind: TraeCnAccountKind): Promise<void> {
    const kindLabel = kind === 'personal' ? '个人账户' : '企业账户';
    try {
      const current = traeLane.status().auth;
      if (current?.state === 'signed-in') {
        const signedKind = current.enterprise === true ? 'enterprise' : 'personal';
        if (signedKind !== kind) {
          const confirm = await vscode.window.showWarningMessage(
            `模型坞：当前 Trae CN 已登录${signedKind === 'personal' ? '个人' : '企业'}账户，改用${kindLabel}登录会替换本地凭据（不影响 Trae 官方客户端的登录状态）。是否继续？`,
            { modal: true },
            '继续登录',
          );
          if (confirm !== '继续登录') return;
        }
      }
      const attempt = await traeLane.beginLogin(kind);
      void vscode.window.showInformationMessage(
        `模型坞：请在浏览器完成 Trae CN ${kindLabel}登录，完成后回到 VS Code。`,
        { modal: false },
        '打开浏览器',
        '我已登录',
      ).then(choice => {
        if (choice === '打开浏览器') void vscode.env.openExternal(vscode.Uri.parse(attempt.authUrl));
      });
      let done = false;
      for (let i = 0; i < 600 && !done; i++) {
        const outcome = traeLane.pollLogin(attempt.state);
        if (outcome.status === 'complete') {
          done = true;
          modelChanges.fire();
          renderStatus();
          const st = traeLane.status();
          const ok = st.catalogError === undefined;
          void vscode.window.showInformationMessage(
            `模型坞：${traeLane.displayName}（${kindLabel}）已登录${st.auth?.nickname ? `（${st.auth.nickname}）` : ''}，已加载 ${traeLane.catalog().length} 个模型${ok ? '' : '（目录刷新失败）'}。`,
          );
          break;
        }
        if (outcome.status === 'error') {
          done = true;
          void vscode.window.showWarningMessage(`模型坞：${traeLane.displayName} 登录失败：${outcome.error ?? '未知错误'}`);
          break;
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      if (!done) {
        traeLane.cancelLogin(attempt.state);
        void vscode.window.showWarningMessage(`模型坞：${traeLane.displayName} 登录超时。请重试。`);
      }
    } catch (error) {
      log(`Trae CN 登录发起失败：${explain(error)}`);
      void vscode.window.showErrorMessage(`模型坞：${traeLane.displayName} 登录失败：${explain(error)}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('safeModelDock.setup', async () => { await setupInteractive(); }),
    vscode.commands.registerCommand('safeModelDock.refresh', async () => {
      await refresh('manual');
      void vscode.window.showInformationMessage(`模型坞：已刷新，显示 ${allModels().length} 个模型。`);
    }),
    vscode.commands.registerCommand('safeModelDock.check', async () => {
      out.show(true);
      await refresh('manual');
      out.appendLine(`模型坞（直连）：显示 ${allModels().length} 个模型。`);
      for (const lane of lanes) {
        const s = await lane.store.status() as any;
        out.appendLine(`  ${lane.displayName}: ${s.state === 'signed-in' ? `已登录${s.nickname ? `（${s.nickname}）` : ''}` : '未登录'}，目录 ${lane.catalog.current().length} 个，来源 ${lane.catalog.source}`);
      }
      out.appendLine(`  ${qwenLane.displayName}: ${qwenLane.isSignedIn() ? '已登录' : '未登录'}，目录 ${qwenLane.catalog().length} 个，来源 ${qwenLane.catalogState.source}`);
      const traeStatus = traeLane.status();
      out.appendLine(`  ${traeLane.displayName}: ${traeLane.isSignedIn() ? `已登录${traeStatus.auth?.nickname ? `（${traeStatus.auth.nickname}）` : ''}${traeStatus.auth?.enterprise === true ? '，企业账户' : '，个人账户'}` : '未登录'}，目录 ${traeLane.isSignedIn() ? traeLane.catalog().length : 0} 个，来源 ${traeStatus.catalogSource ?? 'none'}${traeStatus.catalogError ? `，错误：${traeStatus.catalogError}` : ''}`);
      void vscode.window.showInformationMessage(`模型坞连接正常：${allModels().length} 个模型可用。`);
    }),
        vscode.commands.registerCommand('safeModelDock.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:Jason001.safe-model-dock-vscode')),
    vscode.commands.registerCommand('safeModelDock.pickModels', async () => {
      const candidates = allCandidateModels();
      if (candidates.length === 0) {
        void vscode.window.showInformationMessage('模型坞：没有可选的模型。请先登录并刷新模型。');
        return;
      }
      const current = new Set(allModels().map(m => m.info.id));
      type Item = vscode.QuickPickItem & { modelId?: string };
      const providerLabel = (id: string): string => {
        const provider = id.split('/')[0] ?? '';
        if (provider === 'safe_workbuddy') return 'WorkBuddy · 国内版';
        if (provider === 'safe_workbuddy-global') return 'WorkBuddy AI · 国际版';
        if (provider === 'safe_qwenwork') return '千问办公';
        if (provider === 'safe_trae-cn') return 'Trae CN';
        return provider;
      };
      const items: Item[] = [];
      let lastGroup = '';
      for (const m of candidates) {
        const group = providerLabel(m.info.id);
        if (group !== lastGroup) {
          lastGroup = group;
          const sep = (vscode as any).QuickPickItemKind?.Separator;
          if (sep !== undefined) items.push({ label: group, kind: sep, description: '' });
        }
        items.push({
          label: m.info.name,
          description: m.info.id,
          detail: m.info.detail,
          picked: current.has(m.info.id),
          modelId: m.info.id,
        });
      }
      const qp = vscode.window.createQuickPick<Item>();
      qp.title = '模型坞：选择要显示的模型（按回车保存，Esc 放弃）';
      qp.canSelectMany = true;
      qp.placeholder = '取消勾选 = 隐藏该模型；之后新上架的模型会自动显示';
      qp.items = items;
      const selectAllButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('checklist'), tooltip: '全选所有模型（取消全部隐藏）' };
      qp.buttons = [selectAllButton];
      qp.onDidTriggerButton((button) => {
        if (button !== selectAllButton) return;
        const all = items.filter(i => i.modelId);
        for (const i of all) i.picked = true;
        qp.selectedItems = all;
        qp.value = '';
      });
      const pickedSet = new Set(current);
      qp.selectedItems = items.filter(i => i.picked && i.modelId);
      qp.onDidChangeSelection(sel => {
        pickedSet.clear();
        for (const s of sel) if (s.modelId) pickedSet.add(s.modelId);
      });
      const saved = new Promise<string[] | undefined>((resolve) => {
        qp.onDidAccept(() => {
          const ids = candidates.map(m => m.info.id).filter(id => pickedSet.has(id));
          if (ids.length === 0) {
            void vscode.window.showWarningMessage('模型坞：至少保留一个模型；如果想全部显示，可点右上角的「全选所有模型」按钮。');
            return;
          }
          resolve(ids);
          qp.hide();
        });
        qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
      });
      qp.show();
      const ids = await saved;
      if (!ids) return;
      const visible = new Set(ids);
      const hidden = candidates.map(m => m.info.id).filter(id => !visible.has(id));
      await vscode.workspace.getConfiguration('safeModelDock').update('hiddenModels', hidden, vscode.ConfigurationTarget.Global);
      modelChanges.fire();
      renderStatus();
      void vscode.window.showInformationMessage(`模型坞：已更新，当前显示 ${ids.length} 个模型。`);
    }),
    vscode.commands.registerCommand('safeModelDock.resetModels', async () => {
      const cfg = vscode.workspace.getConfiguration('safeModelDock');
      await cfg.update('hiddenModels', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('freeOnly', false, vscode.ConfigurationTarget.Global);
      modelChanges.fire();
      renderStatus();
      void vscode.window.showInformationMessage(`模型坞：已恢复显示全部模型（${allModels().length} 个）。`);
    }),
    vscode.commands.registerCommand('safeModelDock.logout', async () => {
      type Choice = { label: string; description?: string; action?: () => Promise<void> | void };
      const choices: Choice[] = lanes.map(l => ({
        label: l.displayName,
        description: l.region === 'global' ? '国际版' : '国内版',
        action: async () => { await l.logout(); },
      }));
      choices.push({ label: qwenLane.displayName, description: '千问办公', action: () => { qwenLane.store.clear(); } });
      choices.push({ label: traeLane.displayName, description: 'Trae CN', action: () => { traeLane.logout(); } });
      const pick = await vscode.window.showQuickPick(choices, { title: '模型坞：退出哪个登录' });
      if (!pick) return;
      await pick.action?.();
      modelChanges.fire();
      renderStatus();
      void vscode.window.showInformationMessage(`模型坞：已退出 ${pick.label} 登录。`);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('safeModelDock.freeOnly') || event.affectsConfiguration('safeModelDock.hiddenModels')) {
        modelChanges.fire();
        renderStatus();
      }
    }),
  );

  // Seed from the last saved catalog so a restart shows the same roster
  // before the first live fetch lands.
  for (const lane of lanes) lane.seedFromSavedCatalog();
  void migrateLegacyModelFilter().catch(() => undefined).finally(() => {
    renderStatus();
    void refresh('startup', true);
  });
}

export function deactivate(): void {
  // Everything owned by the extension is registered in context.subscriptions.
}

/**
 * Show a restart prompt only when the vendor declarations actually changed.
 * Vendor ids in package.json (e.g. the 0.7.0 split into per-platform vendors)
 * are only re-read when the extension host restarts; minor version bumps that
 * leave the vendor structure untouched must not nag the user. We compare the
 * stored vendor list with the current one and only offer a restart on change.
 */
async function maybePromptRestart(context: vscode.ExtensionContext): Promise<void> {
  if (!context.globalState) return;
  const vendorKey = 'safeModelDock.knownVendors';
  const versionKey = 'safeModelDock.lastSeenVersion';
  const pkg = (context.extension?.packageJSON ?? {}) as {
    version?: string;
    contributes?: { languageModelChatProviders?: Array<{ vendor: string }> | { vendor: string } };
  };
  const declared = pkg.contributes?.languageModelChatProviders;
  const currentVendors = (Array.isArray(declared) ? declared : declared ? [declared] : [])
    .map(p => p.vendor)
    .filter((v): v is string => typeof v === 'string')
    .sort();
  const previousVendors = context.globalState.get<string[]>(vendorKey);
  const previousVersion = context.globalState.get<string>(versionKey);

  await context.globalState.update(vendorKey, currentVendors);
  await context.globalState.update(versionKey, pkg.version ?? '');

  // First activation after install (nothing recorded yet): no prompt.
  if (previousVendors === undefined) return;
  // Only prompt when the vendor structure actually changed.
  const changed = currentVendors.length !== previousVendors.length
    || currentVendors.some((v, i) => v !== previousVendors[i]);
  if (!changed) return;

  const choice = await vscode.window.showInformationMessage(
    `模型坞已更新${pkg.version ? `到 ${pkg.version}` : ''}。模型提供方声明有变更，需要重启扩展宿主才能生效（仅重启扩展宿主，不影响当前窗口）。`,
    { modal: false },
    '重启扩展宿主',
    '稍后',
  );
  if (choice === '重启扩展宿主') {
    void vscode.commands.executeCommand('workbench.action.restartExtensionHost');
  }
}
