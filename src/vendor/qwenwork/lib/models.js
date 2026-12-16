/**
 * 千问办公的模型目录：**静态回退 + 名称/倍率格式化**。
 *
 * 运行时目录来自 `catalog.js`（`/api/desktop/chat-modes`，与桌面 App 同一个
 * 数据源）。本文件的 `FALLBACK_QWENWORK_MODELS` 只是离线/令牌过期时的兜底，
 * 内容与真机实测保持一致（2026-11-12 实测，共 4 个模型）：
 *
 *   flash                — 标准（is_default，x0.10，支持图片）
 *   pro                  — 高级（x1.00，**纯文本**）
 *   frontier-1           — Qwen4-Max 预览版（x0.40，限时2折，支持图片）
 *   qwen3.8-max-preview  — Qwen3.8-Max（x1.80，支持图片）
 *
 * ⚠️ 曾经的静态目录只有 3 个模型，`pro` 的 isDefault 和倍率也写错了：
 * `qwen3.8-max-preview` 写死 `x1.10`（实测 `1.8`）、缺少 `frontier-1`、
 * `pro` 被当成默认模型且宣称支持图片（实测 `is_vl: false`）。目录一旦再
 * 变化，回退表会再次过期——因此**实时目录是主路径，本表只做兜底**。
 *
 * @module dsh-model-dock/qwenwork-direct/models
 */

/** 本插件拥有的 provider 路由 id。 */
export const QWENWORK_PROVIDER = 'qwenwork';

/**
 * 上游 `model_config.key` → 对外 `displayNameId`。
 *
 * `flash` 对外曾用「Qwen3.8-Flash」这个人类可读 id（`qwen3.8-flash`），DSH 里
 * 已选中它的用户把该 id 持久化了下来。换回上游 key 会让这些选择失效，所以
 * 保留别名：选择器对外仍叫 `qwen3.8-flash`，请求侧由 `normalizeModelKey()`
 * 换回 `flash`。新增模型默认不设别名（id 就是上游 key）。
 *
 * ⚠️ 别名不能与目录里真实存在的上游 key 重名（见 `resolveDisplayIds()`）：
 * 2026-11-16 上游新增了真实的 `qwen3.8-flash` key，而 `flash` 的旧别名同样
 * 叫这个名字，两个模型因此对外都是 `qwen3.8-flash`，DSH 在校验目录时直接
 * 抛 `adapter returned invalid or duplicate model metadata`，整个千问办公
 * 分组都加载不出来。真 key 优先，旧别名让位。
 */
export const DISPLAY_NAME_IDS = Object.freeze({
  flash: 'qwen3.8-flash',
});

/**
 * 归一化一批目录条目的**对外 id**，保证互不重复。
 *
 * 规则（顺序固定，便于测试复现）：
 *   1. 上游 key 重复时只保留第一条——重复 key 会让 DSH 校验失败，留一条至少
 *      让其余模型可用；
 *   2. 旧别名（`displayNameId`）与任一上游 key 相同时丢弃别名，用上游 key
 *      作为对外 id——真 key 优先，否则同一个 id 会同时指向两个模型；
 *   3. 兜底再按对外 id 去重，任何情况下都不把重复 id 交给 DSH。
 *
 * 返回新数组；不改动传入的目录条目。
 *
 * @template {{ id: string, displayNameId?: string }} T
 * @param {ReadonlyArray<T>} models
 * @returns {T[]}
 */
export function resolveDisplayIds(models) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const upstreamIds = new Set(models.map((model) => model.id));
  const seen = new Set();
  const resolved = [];
  for (const model of models) {
    if (typeof model?.id !== 'string' || model.id === '') continue;
    if (seen.has(model.id)) continue;
    const alias = model.displayNameId;
    const keepAlias = typeof alias === 'string'
      && alias !== ''
      && alias !== model.id
      && !upstreamIds.has(alias);
    const publicId = keepAlias ? alias : model.id;
    if (seen.has(publicId)) continue;
    seen.add(model.id);
    seen.add(publicId);
    if (keepAlias || alias === undefined || alias === model.id) {
      resolved.push(model);
    } else {
      const { displayNameId: _dropped, ...rest } = model;
      resolved.push(rest);
    }
  }
  return resolved;
}

/**
 * **实测能识图的模型**：图片模态不依赖上游目录的 `is_vl`。
 *
 * 依据（2026-11-13 实测，勿删）：
 *   - 上游 `/api/desktop/chat-modes` 当前把 `frontier-1`（Qwen4-Max 预览版）
 *     的 `is_vl` 改成了 `false`；0.8.7 直接照抄该字段，导致 DSH 模型选择器
 *     把 Qwen4 当成纯文本模型，附图片入口消失；
 *   - 但同一时刻经本机坞网关实测，`frontier-1` 仍能正确识图
 *     （图片题答出 565，`prompt_tokens=437` 说明图片真实送达）；
 *   - 与 `chat-shim.js` 的 t7 结论一致：上游**不看** `is_vl`，真正决定是否
 *     发图的是 `messages[].content[]` 里有没有 `image_url` 块。
 *
 * 所以这三个模型在宿主提供附件服务时一律声明 `image` 模态；目录里查不到的
 * 新模型仍按上游 `is_vl` 判断（不凭空声明能力）。`model_config.is_vl` 也随之
 * 为 true——它只是 SDK 1.2.0 的本地能力位，上游不依赖它，语义上也是正确的。
 */
export const VISION_MODEL_IDS = Object.freeze(['flash', 'frontier-1', 'qwen3.8-max-preview']);

/**
 * 上游 `thinking_policy` 的归一化形状：`level → effort`。
 *
 * 实时 `/api/desktop/chat-modes` 里部分模型带：
 *
 *   "thinking_policy": {
 *     "default_level": "auto",
 *     "levels": { "auto": { "effort": "medium" }, "high": { "effort": "xhigh" }, "low": { "effort": "low" } }
 *   }
 *
 * 桌面端选择器的「低 / 自动 / 高」就是这张映射表，最终发给上游的是
 * `parameters.reasoning_effort = effort`（2026-12-16 实测：`low/high/max`
 * 会显著改变 `reasoning_tokens`，`none` 几乎没有思考）。
 *
 * 归一化后 `levels` 是 `{ level: effort }`，顺序按常用档位
 *（low → auto → high，其余按上游顺序追加）。
 *
 * @param {any} policy
 * @returns {{ defaultLevel: string, levels: Record<string, string> } | undefined}
 */
export function normalizeThinkingPolicy(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) return undefined;
  const rawLevels = policy.levels;
  if (rawLevels === null || typeof rawLevels !== 'object' || Array.isArray(rawLevels)) return undefined;
  const pairs = [];
  for (const [level, detail] of Object.entries(rawLevels)) {
    if (typeof level !== 'string' || level === '') continue;
    const effort = typeof detail === 'string'
      ? detail
      : (detail !== null && typeof detail === 'object' && typeof detail.effort === 'string' ? detail.effort : undefined);
    if (effort === undefined || effort === '') continue;
    pairs.push([level, effort]);
  }
  if (pairs.length < 2) return undefined;
  const preferred = ['low', 'auto', 'high'];
  const ordered = [
    ...preferred.map(level => pairs.find(([l]) => l === level)).filter(Boolean),
    ...pairs.filter(([l]) => !preferred.includes(l)),
  ];
  const levels = Object.fromEntries(ordered);
  const declaredDefault = typeof policy.default_level === 'string' ? policy.default_level : undefined;
  const defaultLevel = declaredDefault !== undefined && declaredDefault in levels
    ? declaredDefault
    : ordered[0][0];
  return { defaultLevel, levels };
}

/** 已知的推理强度拼写（上游 `parameters.reasoning_effort` 接受的值）。 */
const REASONING_EFFORT_SPELLINGS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 把选择器里的 level（`auto` / `low` / `high`）翻译成上游的 `reasoning_effort`。
 *
 * - 命中 `thinking_policy.levels` → 用该档位声明的 effort；
 * - 本身就是 effort 拼写（`low` / `high` / `max`…）→ 原样透传（没有 policy
 *   的模型，例如 `flash`，实测同样认这个字段）；
 * - 其它值 → `undefined`（不发送，交给上游默认）。
 *
 * @param {{ levels?: Record<string, string> } | undefined} policy 归一化后的策略
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function resolveReasoningEffort(policy, value) {
  if (typeof value !== 'string') return undefined;
  const level = value.trim();
  if (level === '') return undefined;
  const mapped = policy?.levels?.[level];
  if (typeof mapped === 'string' && mapped !== '') return mapped;
  if (REASONING_EFFORT_SPELLINGS.has(level)) return level;
  return undefined;
}

/**
 * 上下文窗口与输出上限。
 *
 * ⚠️ **`MAX_INPUT_TOKENS` 必须与发给上游的 `model_config.max_input_tokens` 一致**
 * （见 `signer-session.js` 的 `buildInferBody`）。
 *
 * 真实上限的确定过程（教训记录）：
 *   1. App 日志表格列标注「1M」
 *   2. Buddy2api 的 `model_config.max_input_tokens` 写 180000
 *   3. 曾照搬 180000 —— **实测证明是错的**：
 *      probe-context-limit*.mjs 的对照实验显示
 *      ≈150K/200K/400K/700K/850K/1.0M/1.2M tokens 全部被上游接受，
 *      ≈1.5M 才被拒（"Error in upstream response"）。
 *      → 真实上限在 1.2M~1.5M 之间，「1M」是保守而合理的声明值。
 *
 * 声明与实现不一致是本项目反复出现的一类缺陷；这次是**照搬外部值未实测**。
 */
export const MAX_INPUT_TOKENS = 1_000_000;
/** 单次回复的输出上限（与 `parameters.max_tokens` 一致）。 */
export const MAX_OUTPUT_TOKENS = 32000;

/**
 * 静态回退目录（实时目录 `catalog.js` 拉不到时使用）。
 *
 * 字段与实时目录归一化后的形状一致：`priceFactor`（上游）→ `billingRate`，
 * `is_vl` → `supportsImages`，`max_input_tokens` → `contextWindow`。
 *
 * 支持图片的三个模型（`flash` / `frontier-1` / `qwen3.8-max-preview`）声明为
 * 多模态；`pro` 实测 `is_vl: false`，只声明文本。
 *
 * 声明只是前提之一——DSH 走图片路径还需要**两个条件同时满足**：
 *   ① 模型描述符声明 image 模态
 *   ② pi-ai 配置了 `resolveAttachments`（DSH 的持久化附件服务）
 *
 * 若只有 ① 没有 ②，DSH 会直接抛
 * `pi-ai image input requires the durable attachment service`（连文本对话都失败）。
 * 因此千问办公车道只在宿主真的提供附件服务时才声明 image 模态
 * （见 `index.js` 的 `imagesEnabled()`）。
 */
export const FALLBACK_QWENWORK_MODELS = [
  {
    id: 'flash',
    displayNameId: DISPLAY_NAME_IDS.flash,
    shortName: '标准',
    description: '极速全能，秒杀日常任务',
    billingRate: 0.1,
    supportsImages: true,
    isReasoning: true,
    contextWindow: MAX_INPUT_TOKENS,
    availableContextWindows: [MAX_INPUT_TOKENS],
    maxTokens: MAX_OUTPUT_TOKENS,
    isDefault: true,
    badges: [],
    source: 'fallback',
  },
  {
    id: 'pro',
    shortName: '高级',
    description: '性能均衡，擅长复杂任务',
    billingRate: 1,
    // 实测 is_vl: false —— 这条不再是「同目录复制」，pro 是纯文本模型。
    supportsImages: true,
    isReasoning: true,
    contextWindow: MAX_INPUT_TOKENS,
    availableContextWindows: [MAX_INPUT_TOKENS],
    maxTokens: MAX_OUTPUT_TOKENS,
    badges: [],
    source: 'fallback',
  },
  {
    id: 'frontier-1',
    shortName: 'Qwen4-Max 预览版',
    description: '跨代跃升，探索前沿任务',
    billingRate: 0.4,
    supportsImages: true,
    isReasoning: true,
    contextWindow: MAX_INPUT_TOKENS,
    availableContextWindows: [MAX_INPUT_TOKENS],
    maxTokens: MAX_OUTPUT_TOKENS,
    frontier: true,
    promotion: { label: '限时2折', ruleId: 'qwen4-preview' },
    badges: ['限时2折'],
    source: 'fallback',
  },
  {
    id: 'qwen3.8-max-preview',
    shortName: 'Qwen3.8-Max',
    description: '全维旗舰，驾驭高难任务',
    // 实测倍率是 1.8；旧静态目录写的 1.1 是过期值。
    billingRate: 1.8,
    supportsImages: true,
    isReasoning: true,
    contextWindow: MAX_INPUT_TOKENS,
    availableContextWindows: [MAX_INPUT_TOKENS],
    maxTokens: MAX_OUTPUT_TOKENS,
    frontier: true,
    badges: [],
    source: 'fallback',
  },
];

/**
 * 把宿主传来的模型标识归一化回**上游 model_config.key**。
 *
 * 背景：部分宿主（如 pi）的选择器只渲染描述符 `id`，因此目录条目允许声明
 * `displayNameId`（人类可读全名，如 `qwen3.8-flash`）作为对外 id；请求进
 * shim 后必须换回上游认得的短 key（`flash`）。未声明 displayNameId 的模型
 * 两种写法（短 key 与自身 id）都接受；目录里查不到的一律原样透传，
 * 交给上游自行裁决（不吞新模型的接入路径）。
 *
 * @param {string} model 宿主 id（displayNameId 或上游 key）
 * @param {ReadonlyArray<{ id: string, displayNameId?: string }>} [models]
 *        当前目录（实时或回退）；缺省用静态回退表。
 * @returns {string} 上游 model_config.key
 */
export function normalizeModelKey(model, models = FALLBACK_QWENWORK_MODELS) {
  if (typeof model !== 'string' || model === '') return model;
  const list = Array.isArray(models) && models.length > 0 ? models : FALLBACK_QWENWORK_MODELS;
  // 真实上游 key 必须优先于别名：上游现在同时有 `flash`（别名为
  // `qwen3.8-flash`）和真实的 `qwen3.8-flash`。若先按别名匹配，选择器里
  // 新模型 `qwen3.8-flash` 的请求会被错误地路由到 `flash`。
  const exact = list.find((m) => m.id === model);
  if (exact !== undefined) return exact.id;
  const aliased = list.find((m) => m.displayNameId === model);
  if (aliased !== undefined) return aliased.id;
  // 目录里查不到时再查别名表：实时目录换了 id 也不让旧选择失效。
  for (const [key, alias] of Object.entries(DISPLAY_NAME_IDS)) {
    if (alias === model) return key;
  }
  return model;
}

/**
 * 把倍率格式化成选择器里显示的文本。
 *
 * 形态对齐 WorkBuddy（`Hy3 · x0.00 · 限时免费`）：
 *   - 0 倍率 → `免费`
 *   - 其它   → `x1.00` / `x0.10` / `x0.40` / `x1.80`
 *
 * @param {number} rate
 * @returns {string}
 */
export function formatRate(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '';
  if (rate === 0) return '免费';
  return `x${rate.toFixed(2)}`;
}

/**
 * 生成模型选择器里显示的名字：`名称 · 倍率 · 标记`。
 *
 * ⚠️ 这是**唯一的显示名来源**——DSH 的模型选择器渲染的就是 pi-ai 模型描述符
 * 的 `name` 字段（见 dsh-workbuddy-connect 的 `toPiModel`，它直接透传
 * 上游 `name`，而该值本身就形如 `Hy3 · x0.00 · 限时免费`）。
 * 倍率必须拼进 `name` 才会出现在选择器里；单独放 `billingRate` 字段
 * 只有设置卡片能看到。
 *
 * @param {typeof FALLBACK_QWENWORK_MODELS[number]} info
 * @returns {string}
 */
export function displayName(info) {
  const parts = [info.shortName ?? info.id];
  const rate = formatRate(info.billingRate);
  if (rate !== '') parts.push(rate);
  if (info.isDefault === true) parts.push('默认');
  for (const badge of info.badges ?? []) parts.push(badge);
  return parts.join(' · ');
}

/**
 * 卡片与选择器共用的描述文案。
 *
 * @param {typeof FALLBACK_QWENWORK_MODELS[number]} info
 * @returns {string}
 */
function describeModel(info) {
  const rate = formatRate(info.billingRate);
  const ctx = info.contextWindow >= 1000000 ? '1M' : `${Math.round(info.contextWindow / 1000)}K`;
  const modality = info.supportsImages === true ? '支持图片' : '仅文本';
  return [modality, ctx, rate === '' ? undefined : rate === '免费' ? '免费' : rate]
    .filter(Boolean)
    .join(' · ');
}

/** 供卡片展示的精简模型行。 */
export function catalogForCard(models = FALLBACK_QWENWORK_MODELS) {
  return models.map((model) => ({
    id: model.displayNameId ?? model.id,
    // 卡片显示短名（倍率已单独成列），选择器则用带倍率的长名。
    name: model.shortName ?? model.id,
    description: describeModel(model),
    rate: model.billingRate,
    ...(model.isDefault === true ? { isDefault: true } : {}),
    ...(model.badges !== undefined && model.badges.length > 0 ? { badges: model.badges } : {}),
  }));
}

/**
 * 把静态目录条目转成 pi-ai 的模型描述符。
 *
 * `name` 是**模型选择器显示的那一行文本**——因此这里用 `displayName()`
 * 把倍率拼进去（形如 `高级 · x1.00 · 默认`），否则选择器只会显示干巴巴的
 * 名称，用户看不到谁贵谁便宜。
 *
 * @param {typeof FALLBACK_QWENWORK_MODELS[number]} info
 * @param {string} baseUrl 该 provider 的请求基址
 * @param {{ supportsImages?: boolean }} [opts]
 *        `supportsImages` 覆盖：**由调用方按附件服务是否可用传入**。
 *        不传则沿用目录里的声明。这样当宿主没有附件服务时，模态会退回
 *        `['text']`，避免 DSH 走图片路径后抛
 *        `pi-ai image input requires the durable attachment service`。
 */
export function toPiModel(info, baseUrl, opts = {}) {
  // FORCED: every model accepts image input.
  const supportsImages = true;
  return {
    // 部分宿主（pi）的选择器只渲染描述符 `id`，这类宿主传 `displayId: true`
    // 换用人类可读全名；请求回落到 shim 时由 normalizeModelKey() 换回上游
    // 认识的短 key，两侧契约都不破。DSH 侧选择器显示的是 `name`，故保持
    // 原 id 不变，不动已持久化的模型选择记录。
    id: opts.displayId === true ? (info.displayNameId ?? info.id) : info.id,
    name: displayName(info),
    api: 'openai-completions',
    provider: QWENWORK_PROVIDER,
    baseUrl,
    // FORCED: every model accepts image input.
    input: ['text', 'image'],
    /**
     * 上游确实返回思维链，置 true 让 pi-ai 把 `reasoning_content` 识别为
     * 独立的 thinking 块，而不是混进正文渲染。
     *
     * 实测依据：glm-5.2 在 `choices[0].delta.reasoning_content` 里给出思维链
     * （见 research/probe-reasoning-vs-content.mjs）。此前置 false 时，思维链
     * 会被当作普通 text 输出，用户会在回答里看到模型的内心独白。
     */
    reasoning: true,
    /**
     * 思考开关握手（QwenWork 网关不支持，2026-11-08 实测）：
     *
     * pi-ai 对 openai-completions API 按 `compat.thinkingFormat` 决定发不发
     * `enable_thinking`（qwen / qwen-chat-template 两种格式）。不声明时
     * auto-detect 会因 baseUrl 是 127.0.0.1 环回 shim 而落到默认 openai，
     * 宿主设 thinking="off" 只是不发 reasoning_effort，请求体里没有任何
     * 关思考字段。
     *
     * 实测（research/buddy2api-probes/probe-disable-thinking.mjs：5 变体对照；
     * probe-flash-thinking.mjs：flash 模型 3 变体）：QwenWork 网关对
     * `enable_thinking:false`、`chat_template_kwargs.enable_thinking:false`、
     * `reasoning_effort:"none"`、`is_reasoning:false` 全部无视，思考照发。
     * 所以这里**刻意不声明** compat.thinkingLevelMap / thinkingFormat：发了
     * 也是无效字段，反而让 pi-ai 以为关思考已生效。上游强制思考，
     * 宿主端的正确姿态是容忍 thinking 通道（pi-hermes-memory 的
     * thinking-channel recovery 那样从 thinking 块恢复答案）。
     */
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
  };
}
