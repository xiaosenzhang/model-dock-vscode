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
} from './traecn.js';

const VENDOR = 'safe-model-dock';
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
  function showPaidModels(): boolean {
    return vscode.workspace.getConfiguration('safeModelDock').get<boolean>('showPaidModels', true) === true;
  }

  /**
   * Explicit model pick-list (the "选择显示的模型…" QuickPick). Empty / unset
   * means "use the default trimming rules below".
   */
  function enabledModels(): string[] | undefined {
    const value = vscode.workspace.getConfiguration('safeModelDock').get<unknown>('enabledModels');
    if (!Array.isArray(value)) return undefined;
    const ids = value.filter((x): x is string => typeof x === 'string' && x !== '');
    return ids.length > 0 ? ids : undefined;
  }

  /** The one model the CN (WorkBuddy) group keeps when showPaidModels is off. */
  const CN_DEFAULT_MODEL_ID = 'deepseek-v4.1-flash';
  /** The one model the 千问办公 group keeps when showPaidModels is off. */
  const QWENWORK_DEFAULT_MODEL_ID = 'deepseek-flash';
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
   * The models the VS Code provider actually lists.
   *
   * 1. `safeModelDock.enabledModels` (the QuickPick pick-list) wins when set.
   * 2. Otherwise, with `showPaidModels` on (default) everything is listed; turning
   *    it off trims to: WorkBuddy AI = free-only, WorkBuddy CN =
   *    deepseek-v4.1-flash, 千问办公 = deepseek-flash.
   */
  function allModels(): ModelEntry[] {
    const candidates = allCandidateModels();
    const picked = enabledModels();
    if (picked !== undefined) {
      const set = new Set(picked);
      return candidates.filter(m => set.has(m.info.id));
    }
    if (showPaidModels()) return candidates;
    const out: ModelEntry[] = [];
    for (const m of candidates) {
      const provider = m.info.id.split('/')[0];
      if (provider === 'safe_workbuddy-global') {
        // Free models only (billing.free === true -> the detail/tooltip says 免费).
        if (m.dock.free === true) out.push(m);
      } else if (provider === 'safe_workbuddy' || provider === 'safe_qwenwork') {
        const defaultId = provider === 'safe_qwenwork' ? QWENWORK_DEFAULT_MODEL_ID : CN_DEFAULT_MODEL_ID;
        if (m.upstreamModelId === defaultId) out.push(m);
      } else if (provider === 'safe_trae-cn') {
        // Trae CN is a paid lane with no free default; hide it in trimmed mode.
      } else {
        out.push(m);
      }
    }
    return out;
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

  const provider: vscode.LanguageModelChatProvider = {
    onDidChangeLanguageModelChatInformation: modelChanges.event,

    async provideLanguageModelChatInformation(_options, token) {
      if (token.isCancellationRequested) return [];
      return allModels().map(m => m.info);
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

  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(VENDOR, provider));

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
    choices.push({ label: traeLane.displayName, description: 'Trae CN（浏览器授权登录）', action: () => loginTraeCn() });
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
          : `${visibleCount} 个模型（完整目录 ${qwenLane.catalog().length} 个，可在设置 safeModelDock.showPaidModels 中开启）`;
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
  async function loginTraeCn(): Promise<void> {
    try {
      const attempt = await traeLane.beginLogin();
      void vscode.window.showInformationMessage(
        '模型坞：请在浏览器完成 Trae CN 登录，完成后回到 VS Code。',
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
            `模型坞：${traeLane.displayName} 已登录${st.auth?.nickname ? `（${st.auth.nickname}）` : ''}，已加载 ${traeLane.catalog().length} 个模型${ok ? '' : '（目录刷新失败）'}。`,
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
      out.appendLine(`  ${traeLane.displayName}: ${traeLane.isSignedIn() ? `已登录${traeStatus.auth?.nickname ? `（${traeStatus.auth.nickname}）` : ''}` : '未登录'}，目录 ${traeLane.isSignedIn() ? traeLane.catalog().length : 0} 个，来源 ${traeStatus.catalogSource ?? 'none'}${traeStatus.catalogError ? `，错误：${traeStatus.catalogError}` : ''}`);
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
          // QuickPickItemKind.Separator is only present in current VS Code
          // (and not in the test host stub): guard so older hosts still work.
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
      const picked = await vscode.window.showQuickPick(items, {
        title: '模型坞：选择要显示的模型（勾选后保存）',
        canPickMany: true,
        placeHolder: '已勾选当前显示的模型；再勾选其它模型就会出现在模型选择器里',
      });
      if (!picked) return;
      const ids = (picked as Item[]).map(i => i.modelId).filter((x): x is string => typeof x === 'string');
      if (ids.length === 0) {
        void vscode.window.showWarningMessage('模型坞：至少选择一个模型。');
        return;
      }
      // Store the explicit pick-list. Selecting all candidates is equivalent to
      // selecting everything, so it stays an explicit list as well.
      await vscode.workspace.getConfiguration('safeModelDock').update('enabledModels', ids, vscode.ConfigurationTarget.Global);
      modelChanges.fire();
      renderStatus();
      void vscode.window.showInformationMessage(`模型坞：已更新，显示 ${allModels().length} 个模型。`);
    }),
    vscode.commands.registerCommand('safeModelDock.resetModels', async () => {
      await vscode.workspace.getConfiguration('safeModelDock').update('enabledModels', undefined, vscode.ConfigurationTarget.Global);
      modelChanges.fire();
      renderStatus();
      void vscode.window.showInformationMessage(`模型坞：已恢复默认显示（${allModels().length} 个模型）。`);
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
      if (event.affectsConfiguration('safeModelDock.showPaidModels') || event.affectsConfiguration('safeModelDock.enabledModels')) {
        modelChanges.fire();
        renderStatus();
      }
    }),
  );

  // Seed from the last saved catalog so a restart shows the same roster
  // before the first live fetch lands.
  for (const lane of lanes) lane.seedFromSavedCatalog();
  renderStatus();
  void refresh('startup', true);
}

export function deactivate(): void {
  // Everything owned by the extension is registered in context.subscriptions.
}
