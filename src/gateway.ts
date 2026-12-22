/**
 * Pure gateway client and OpenAI <-> VS Code conversion.
 *
 * No `vscode` import here: the protocols are exercised directly by Node tests.
 * No DSH/desktop token or Keychain entry is ever read. The model dock keeps
 * those credentials, and exposes only its own generated loopback gateway key.
 */
import { readFile } from 'node:fs/promises';

export const GATEWAY_SERVICE = 'dsh-model-dock-gateway';
/** Must stay in step with the installed DSH local gateway (32 MiB). */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_TSV = 32 * 1024 * 1024;

export type GatewayConfig = { url: string; key: string; profile: string | null; source: 'profile' | 'manual' };
export type ProviderCapabilities = { imageInput: boolean; toolCalling: boolean };
export type ModelConfigurationProperty = {
  type: string;
  group?: string;
  enum?: readonly unknown[];
  enumItemLabels?: string[];
  enumDescriptions?: string[];
  default?: unknown;
};
export type ModelConfigurationSchema = { properties: Record<string, ModelConfigurationProperty> };
export type DockModel = {
  id: string;
  provider: string;
  name: string;
  free: boolean;
  rate?: string;
  contextWindow: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: ProviderCapabilities;
};
export type VsModel = {
  id: string;
  name: string;
  family: string;
  version: string;
  tooltip: string;
  detail: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: { imageInput?: boolean; toolCalling?: boolean | number };
  configurationSchema?: ModelConfigurationSchema;
};
export type RegisteredModel = { info: VsModel; dock: DockModel };

export class DockError extends Error {
  constructor(message: string, readonly code: 'not-running' | 'unauthorized' | 'upstream' | 'protocol' | 'config' = 'upstream') {
    super(message);
    this.name = 'DockError';
  }
}

/** Gateway config path for a DSH profile. This plain JSON contains no account token. */
export function profileGatewayPath(profileDir: string): string {
  return `${profileDir.replace(/[\\/]+$/, '')}/.dsh-model-dock/gateway.json`;
}

/** Only an http loopback gateway URL, with no credentials/query/fragment. */
export function validateGatewayUrl(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new DockError('本地 API 地址不是有效 URL。', 'config');
  }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    throw new DockError('仅接受本机 http://127.0.0.1、http://localhost 或 http://[::1] 地址。', 'config');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new DockError('本地 API 地址不能携带用户名、查询参数或锚点。', 'config');
  }
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  u.pathname = u.pathname.replace(/\/+$/, '');
  if (u.pathname === '') u.pathname = '/v1';
  if (u.pathname === '/') u.pathname = '/v1';
  if (u.pathname !== '/v1') {
    throw new DockError('地址应填安全模型坞的 /v1 地址，例如 http://127.0.0.1:18666/v1。', 'config');
  }
  return u.toString().replace(/\/$/, '');
}

/** Read one plain gateway settings file, without calling a shell or parsing YAML. */
export async function loadGatewayConfig(path: string, profileDir: string): Promise<GatewayConfig> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new DockError(code === 'ENOENT'
      ? `找不到安全模型坞的本地 API 配置（${path}）。请确认已安装安全模型坞插件，并在其面板中开启 Local API。`
      : `无法读取安全模型坞的本地 API 配置：${(error as Error).message}`, 'config');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new DockError('本地 API 配置不是有效 JSON。', 'config'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new DockError('本地 API 配置格式不正确。', 'config');
  const p = parsed as Record<string, unknown>;
  const port = p.port;
  if (!Number.isInteger(port) || (port as number) < 1024 || (port as number) > 65535) {
    throw new DockError('安全模型坞配置中的端口无效。', 'config');
  }
  if (p.enabled !== true) {
    throw new DockError('安全模型坞的 Local API 尚未开启。请在 DSH 的「安全模型坞」面板底部打开 Enable local API，然后重试。', 'not-running');
  }
  if (typeof p.key !== 'string' || p.key.trim().length < 16) {
    throw new DockError('安全模型坞未生成有效的本地 API 密钥，请打开面板中的 Local API 设置。', 'config');
  }
  return { url: validateGatewayUrl(`http://127.0.0.1:${port}/v1`), key: p.key.trim(), profile: profileDir, source: 'profile' };
}

function isObject(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  safe_workbuddy: 'WorkBuddy',
  'safe_workbuddy-global': 'WorkBuddy AI',
  safe_qwenwork: '千问办公',
  'safe_trae-cn': 'Trae CN',
  safe_qoder: 'Qoder',
  'safe_qoder-cn': 'Qoder 国内版',
};

/** Capabilities verified against the installed model dock and real requests. */
export function capabilitiesForProvider(provider: string): ProviderCapabilities {
  // WorkBuddy (both lanes) and QwenWork accepted and correctly described a test
  // image via this gateway (re-verified 2026-12-16 for the WorkBuddy lanes).
  // Qoder's upstream still doesn't resolve chat images. All of these have been
  // observed completing model tool calls. Unsupported providers stay
  // conservative rather than advertising untested features.
  if (provider === 'safe_qwenwork' || provider === 'safe_trae-cn') return { imageInput: true, toolCalling: true };
  if (provider === 'safe_workbuddy' || provider === 'safe_workbuddy-global') return { imageInput: true, toolCalling: true };
  if (provider === 'safe_qoder' || provider === 'safe_qoder-cn') return { imageInput: false, toolCalling: true };
  return { imageInput: false, toolCalling: false };
}

/**
 * Build VS Code metadata from an already-normalised DockModel. Do not feed a
 * DockModel back through toRegisteredModel: it has no context_window field,
 * so the window would silently fall back to 128K.
 */
export function registeredDockModel(dock: DockModel, enabledProviders?: ReadonlySet<string>): RegisteredModel | null {
  if (enabledProviders && !enabledProviders.has(dock.provider)) return null;
  const { id, name, provider, free, rate, contextWindow, maxInputTokens, maxOutputTokens, capabilities } = dock;
  const label = PROVIDER_LABELS[provider] ?? provider.replace(/^safe_/, '');
  const billing = free ? '免费' : rate ? `倍率 ${rate}` : '未标注价格';
  const info: VsModel = {
    id, name, family: provider, version: '1',
    detail: `${label} · ${billing}`,
    tooltip: `${name}\n${label} · ${billing}\n上下文 ${Math.round(contextWindow / 1000)}K token。由安全模型坞经本机网关提供。收费与否以上游及 DSH 面板实时目录为准。`,
    maxInputTokens, maxOutputTokens,
    capabilities: { imageInput: capabilities.imageInput, toolCalling: capabilities.toolCalling },
  };
  return { info, dock };
}

/**
 * Build metadata for VS Code. /v1/models gives id, name, rate, free and
 * context_window. Output-window metadata isn't present on that public API, so
 * reserve a conservative, bounded budget from the reported context.
 */
export function toRegisteredModel(raw: Record<string, unknown>, enabledProviders?: ReadonlySet<string>): RegisteredModel | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || raw.id === '') return null;
  const slash = raw.id.indexOf('/');
  if (slash <= 0 || slash === raw.id.length - 1) return null;
  const provider = raw.id.slice(0, slash);
  if (enabledProviders && !enabledProviders.has(provider)) return null;
  const rawWindow = Number(raw.context_window);
  const contextWindow = Number.isFinite(rawWindow) && rawWindow >= 4096 ? Math.min(rawWindow, 4_000_000) : 128000;
  const maxOutputTokens = Math.max(1024, Math.min(32768, Math.floor(contextWindow / 4)));
  const maxInputTokens = Math.max(3072, contextWindow - maxOutputTokens);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.id.slice(slash + 1);
  const free = raw.free === true;
  const rate = typeof raw.rate === 'string' && raw.rate ? raw.rate : undefined;
  const capabilities = capabilitiesForProvider(provider);
  const dock: DockModel = { id: raw.id, provider, name, free, ...(rate ? { rate } : {}), contextWindow, maxInputTokens, maxOutputTokens, capabilities };
  return registeredDockModel(dock);
}

export function stringifyToolResult(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return isObject(content) && typeof content.value === 'string' ? content.value : JSON.stringify(content ?? '');
  const text: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') text.push(part);
    else if (isObject(part) && part.mimeType && part.data) text.push('[工具返回了一张图片；当前仅发送文本工具结果]');
    else if (isObject(part) && typeof part.value === 'string') text.push(part.value);
    else if (isObject(part) && Array.isArray(part.content)) text.push(stringifyToolResult(part.content));
    else if (part !== undefined) {
      try { text.push(JSON.stringify(part)); } catch { text.push(String(part)); }
    }
  }
  return text.join('\n');
}

/** VS Code DataPart → a data URL for the OpenAI-compatible gateway. */
export function imageDataUrl(data: unknown, mime: unknown): string | null {
  const bytes = data instanceof Uint8Array ? data
    : (data instanceof ArrayBuffer ? new Uint8Array(data)
      : (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null));
  if (!bytes || bytes.length === 0 || bytes.length > MAX_TSV || typeof mime !== 'string' || !/^image\/(png|jpeg|jpg|gif|webp)$/i.test(mime)) return null;
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

export type VsMessage = {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
};

/**
 * Preserve function names/ids and complete tool results. VS Code places tool
 * results in User messages after Assistant tool-call messages; the gateway
 * needs a separate role:"tool" message for each result. Plain text stays a
 * string for compatibility; image requests use the OpenAI content array.
 */
export function convertMessages(messages: readonly any[]): { messages: VsMessage[]; images: boolean } {
  const out: VsMessage[] = [];
  let anyImages = false;
  for (const msg of messages) {
    if (!isObject(msg)) continue;
    const isAssistant = msg.role === 2;
    const parts: unknown[] = Array.isArray(msg.content) ? msg.content : [msg.content];
    if (isAssistant) {
      const texts: string[] = [];
      const calls: NonNullable<VsMessage['tool_calls']> = [];
      for (const part of parts) {
        if (isObject(part) && typeof part.callId === 'string' && typeof part.name === 'string') {
          calls.push({ id: part.callId, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) } });
        } else if (isObject(part) && typeof part.value === 'string') texts.push(part.value);
        else if (typeof part === 'string') texts.push(part);
      }
      // Tool calls must precede their result messages, even if there is no prose.
      if (texts.length || calls.length) {
        out.push({ role: 'assistant', content: texts.join(''), ...(calls.length ? { tool_calls: calls } : {}) });
      }
      continue;
    }
    const content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
    let hasImage = false;
    for (const part of parts) {
      if (isObject(part) && typeof part.callId === 'string' && ('content' in part)) {
        out.push({ role: 'tool', tool_call_id: part.callId, content: stringifyToolResult(part.content) });
        continue;
      }
      if (isObject(part) && typeof part.mimeType === 'string' && part.data) {
        const url = imageDataUrl(part.data, part.mimeType);
        if (url) {
          content.push({ type: 'image_url', image_url: { url } });
          hasImage = true;
          anyImages = true;
        } else {
          content.push({ type: 'text', text: `[未发送不支持的图片内容：${part.mimeType}]` });
        }
        continue;
      }
      if (isObject(part) && typeof part.value === 'string') content.push({ type: 'text', text: part.value });
      else if (typeof part === 'string') content.push({ type: 'text', text: part });
    }
    if (content.length) {
      out.push({ role: 'user', content: hasImage ? content : content.map(x => (x as { text: string }).text).join('') });
    }
  }
  return { messages: out, images: anyImages };
}

/** `mode` is vscode.LanguageModelChatToolMode: Auto=1, Required=2. */
export function toOpenAiRequest(model: DockModel, messages: readonly any[], options: any, mode?: number): Record<string, unknown> {
  const converted = convertMessages(messages);
  const body: Record<string, unknown> = {
    model: model.id,
    messages: converted.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (converted.images && !model.capabilities.imageInput) {
    throw new DockError(`模型 ${model.name} 的转发通道不接受图片输入；请切换支持识图的模型。`, 'protocol');
  }
  const tools = Array.isArray(options?.tools) ? options.tools.filter((t: any) => isObject(t) && typeof t.name === 'string') : [];
  if (tools.length) {
    if (!model.capabilities.toolCalling) {
      throw new DockError(`模型 ${model.name} 不声明工具调用支持；请切换支持工具调用的模型。`, 'protocol');
    }
    body.tools = tools.map((t: any) => ({
      type: 'function',
      function: { name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: isObject(t.inputSchema) ? t.inputSchema : { type: 'object', properties: {} } },
    }));
    if (mode === 2) body.tool_choice = 'required';
  }
  if (options?.modelOptions?.max_tokens && Number.isFinite(options.modelOptions.max_tokens) && options.modelOptions.max_tokens > 0) {
    body.max_tokens = Math.min(Math.floor(options.modelOptions.max_tokens), model.maxOutputTokens);
  }
  // The model picker's "Effort Level" selection arrives as modelConfiguration.
  // Only the WorkBuddy lanes declare this schema; the shim's prepareBody hook
  // rewrites "default"/"off" into the model's declared default and forwards
  // the concrete level as `reasoning_effort`.
  const effort = options?.modelConfiguration?.reasoningEffort;
  if (typeof effort === 'string' && effort.trim() !== '') {
    body.reasoning_effort = effort.trim();
  }
  return body;
}

function parseToolArgs(raw: string): Record<string, unknown> {
  let args: unknown;
  try { args = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new DockError('模型返回的工具参数不是有效 JSON。', 'protocol'); }
  if (!isObject(args)) throw new DockError('模型返回的工具参数必须是 JSON 对象。', 'protocol');
  return args;
}

type StreamSink = {
  text: (s: string) => void;
  tool: (call: { id: string; name: string; arguments: Record<string, unknown> }) => void;
  finish: (reason: string) => void;
  /** Upstream token usage, when the provider reports it (OpenAI `stream_options.include_usage`). */
  usage?: (usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) => void;
};

/** Normalise an upstream `usage` object; returns undefined when it has no usable numbers. */
function readUsage(raw: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
  if (!isObject(raw)) return undefined;
  const prompt = Number(raw.prompt_tokens);
  const completion = Number(raw.completion_tokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) return undefined;
  const totalRaw = Number(raw.total_tokens);
  return {
    prompt_tokens: Math.round(prompt),
    completion_tokens: Math.round(completion),
    total_tokens: Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw) : Math.round(prompt + completion),
  };
}

/**
 * Consume standard SSE from the model dock. Reasoning deltas are not answer
 * text, so they are intentionally not emitted. Tool-call deltas are collected
 * by index. Comments, mixed lines, CRLF and multi-line data fields are
 * handled. A finished transport without [DONE] is a failure: a partial answer
 * must not masquerade as a complete one.
 */
export async function consumeSse(body: ReadableStream<Uint8Array>, on: StreamSink): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  let finishReason = '';
  let sawChunk = false;
  let emittedContent = false;
  let done = false;
  let eventData: string[] = [];
  const dispatch = (): void => {
    if (!eventData.length) return;
    const data = eventData.join('\n').trim(); eventData = [];
    if (!data) return;
    if (data === '[DONE]') { done = true; return; }
    let chunk: any;
    try { chunk = JSON.parse(data); } catch { throw new DockError('本地 API 返回了无法解析的流式数据。', 'protocol'); }
    if (!isObject(chunk)) throw new DockError('本地 API 返回了无效的流式数据。', 'protocol');
    if (chunk.error) {
      const e = chunk.error;
      throw new DockError(typeof e === 'string' ? e : String(e.message ?? '模型报了未知错误。'), 'upstream');
    }
    const usage = readUsage(chunk.usage);
    if (usage) on.usage?.(usage);
    if (!Array.isArray(chunk.choices)) return;
    for (const choice of chunk.choices) {
      if (!isObject(choice)) continue;
      sawChunk = true;
      const delta = isObject(choice.delta) ? choice.delta : {};
      if (typeof delta.content === 'string' && delta.content) { on.text(delta.content); emittedContent = true; }
      for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isObject(tc)) continue;
        const index = Number.isInteger(tc.index) ? tc.index : 0;
        const old = calls.get(index) ?? { id: '', name: '', arguments: '' };
        if (typeof tc.id === 'string' && tc.id) old.id = tc.id;
        if (isObject(tc.function)) {
          if (typeof tc.function.name === 'string') old.name += tc.function.name;
          if (typeof tc.function.arguments === 'string') old.arguments += tc.function.arguments;
        }
        calls.set(index, old);
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
    }
  };
  try {
    while (true) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try { part = await reader.read(); } catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        throw new DockError(`模型流在传输中断开：${(error as Error).message || '连接已关闭'}`, 'protocol');
      }
      if (part.done) break;
      pending += decoder.decode(part.value, { stream: true });
      if (pending.length > MAX_TSV) throw new DockError('模型流单条缓冲过大，已中止。', 'protocol');
      let nl: number;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        if (line === '') { dispatch(); continue; }
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:')) eventData.push(line.slice(5).replace(/^ /, ''));
      }
    }
    pending += decoder.decode();
    if (pending.trim()) {
      for (const line of pending.split(/\r?\n/)) {
        if (line.startsWith('data:')) eventData.push(line.slice(5).replace(/^ /, ''));
        else if (line === '[DONE]') done = true;
      }
    }
    dispatch();
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  if (!done) throw new DockError('模型流在完成信号前中断。请重试，或换一个模型。', 'protocol');
  if (!sawChunk) throw new DockError('模型流没有返回聊天内容。', 'protocol');
  for (const [index, call] of [...calls].sort((a, b) => a[0] - b[0])) {
    if (!call.name) throw new DockError('模型发出了没有函数名的工具调用。', 'protocol');
    const args = parseToolArgs(call.arguments);
    on.tool({ id: call.id || `dock-${Date.now()}-${index}`, name: call.name, arguments: args });
    emittedContent = true;
  }
  if (!finishReason && calls.size) finishReason = 'tool_calls';
  if (!emittedContent) {
    throw new DockError(finishReason === 'length'
      ? '模型消耗完输出预算，未返回正文或工具调用。请调大输出上限或换一个模型。'
      : '模型只返回了思考内容，没有可显示的正文或工具调用。请调大输出上限或换一个模型。', 'protocol');
  }
  on.finish(finishReason || 'stop');
}

/** Non-stream JSON is handled as a fallback for a compatible gateway. */
export async function consumeJson(doc: any, on: StreamSink): Promise<void> {
  if (!isObject(doc) || !Array.isArray(doc.choices)) throw new DockError('本地 API 返回的不是有效的聊天响应。', 'protocol');
  const usage = readUsage(doc.usage);
  if (usage) on.usage?.(usage);
  const choice = doc.choices[0];
  if (!isObject(choice) || !isObject(choice.message)) throw new DockError('本地 API 的聊天响应缺少 message。', 'protocol');
  const msg = choice.message;
  let emitted = false;
  if (typeof msg.content === 'string' && msg.content) { on.text(msg.content); emitted = true; }
  for (const [index, tc] of (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).entries()) {
    if (!isObject(tc) || typeof tc.function?.name !== 'string') continue;
    const args = typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {});
    on.tool({ id: typeof tc.id === 'string' ? tc.id : `dock-json-${index}`, name: tc.function.name, arguments: parseToolArgs(args) });
    emitted = true;
  }
  if (!emitted) throw new DockError('模型只返回了思考内容，没有可显示的正文或工具调用。', 'protocol');
  on.finish(typeof choice.finish_reason === 'string' ? choice.finish_reason : 'stop');
}

type Fetch = typeof fetch;

/** Local OpenAI-compatible client. Sensitive values are never included in thrown errors. */
export class GatewayClient {
  constructor(private readonly fetchImpl: Fetch = fetch) {}

  private async request(config: GatewayConfig, path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const aborter = new AbortController();
    const cancel = (): void => aborter.abort(signal?.reason);
    if (signal?.aborted) aborter.abort(signal.reason);
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await this.fetchImpl(config.url.replace(/\/v1$/, '') + path, {
        ...init,
        redirect: 'error', // never forward the generated bearer key to another origin
        signal: aborter.signal,
        headers: { ...(init.headers ?? {}), authorization: `Bearer ${config.key}`, accept: init.method === 'POST' ? 'text/event-stream' : 'application/json' },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new DockError(`无法连接安全模型坞本地 API（${(error as Error).message}）。请确认 DSH 正在运行，并在「安全模型坞」面板底部开启 Local API。`, 'not-running');
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  private async error(r: Response): Promise<DockError> {
    let detail = '';
    try { detail = (await r.text()).slice(0, 2200); } catch { /* empty body */ }
    let message = detail;
    try { const d = JSON.parse(detail); message = String(d?.error?.message ?? d?.message ?? detail); } catch { /* plain text */ }
    if (r.status === 401) {
      return new DockError('本地 API 密钥不匹配或已轮换，也可能是模型坞的桌面登录已过期。请打开 DSH 的安全模型坞检查，再刷新模型。', 'unauthorized');
    }
    return new DockError(`模型调用失败（HTTP ${r.status}）${message ? `：${message}` : ''}`, 'upstream');
  }

  async verify(config: GatewayConfig, signal?: AbortSignal): Promise<void> {
    const r = await this.request(config, '/health', { method: 'GET' }, signal);
    if (r.status === 401) throw new DockError('本地 API 密钥不匹配。请在安全模型坞面板确认当前密钥，再刷新模型。', 'unauthorized');
    if (!r.ok) throw new DockError(`安全模型坞服务检查失败（HTTP ${r.status}）。`, 'upstream');
    let body: any;
    try { body = await r.json(); } catch { throw new DockError('这个端口不是安全模型坞的本地 API。', 'protocol'); }
    if (body?.service !== GATEWAY_SERVICE) throw new DockError('这个端口没有返回安全模型坞的服务标识。', 'protocol');
  }

  /** `verify` separately authenticates; this endpoint also validates the generated key. */
  async models(config: GatewayConfig, signal?: AbortSignal, verify = true): Promise<DockModel[]> {
    if (verify) await this.verify(config, signal);
    const r = await this.request(config, '/v1/models', { method: 'GET' }, signal);
    if (!r.ok) throw await this.error(r);
    let doc: any;
    try { doc = await r.json(); } catch { throw new DockError('模型列表不是有效 JSON。', 'protocol'); }
    if (!Array.isArray(doc?.data)) throw new DockError('模型列表缺少 data 数组。', 'protocol');
    const list: DockModel[] = []; const seen = new Set<string>();
    for (const row of doc.data) {
      if (!isObject(row) || typeof row.id !== 'string' || !row.id.includes('/') || seen.has(row.id)) continue;
      const registered = toRegisteredModel(row);
      if (registered) { seen.add(row.id); list.push(registered.dock); }
    }
    return list;
  }

  async chat(config: GatewayConfig, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const serialized = JSON.stringify(body);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > MAX_BODY_BYTES) {
      throw new DockError(
        `本次请求约 ${(bytes / (1024 * 1024)).toFixed(1)} MiB，超过本机网关的 ${MAX_BODY_BYTES / (1024 * 1024)} MiB 请求体上限。请缩短上下文、减少大图片或新建会话后重试。`,
        'protocol',
      );
    }
    const r = await this.request(config, '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: serialized,
    }, signal);
    if (!r.ok) throw await this.error(r);
    if (!r.body) throw new DockError('模型返回了空响应。', 'protocol');
    return r;
  }
}
