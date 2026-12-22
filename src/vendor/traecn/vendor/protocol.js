export const VERSION = '0.1.0'
export const FUNCTIONS = ['chat_v3', 'solo_work_lite', 'solo_agent', 'solo_agent_lite', 'solo_coder']
export const SITES = {
  'trae-cn': { name: 'Trae CN', region: 'CN', web: 'https://www.trae.cn', auth: 'https://api.trae.cn', api: 'https://trae-api-cn.mchost.guru', console: 'https://console.enterprise.trae.cn', client: 'ono9krqynydwx5', plugin: '2.3.24254', ide: '3.3.65' },
  'trae-global': { name: 'Trae Global', region: 'SG', web: 'https://www.trae.ai', auth: 'https://growsg-normal.trae.ai', api: 'https://coresg-normal.trae.ai', us: 'https://coreva-normal.trae.ai', pay: 'https://api-sg-central.trae.ai', usPay: 'https://api-us-east.trae.ai', console: 'https://console.enterprise.trae.ai', client: 'ono9krqynydwx5', plugin: '2.3.62834', ide: '3.5.51' },
}
export const PATHS = { chat: '/api/agent/v3/llm_utils_chat', models: '/api/ide/v1/batch_get_detail_param', model: '/api/ide/v1/get_detail_param', exchange: '/cloudide/api/v3/trae/oauth/ExchangeToken', deviceExchange: '/trae/api/v3/oauth/ExchangeToken', credits: '/trae/api/v2/pay/ide_user_ent_usage', dollar: '/trae/api/v1/pay/user_current_entitlement_list', status: '/trae/api/v2/ug/checkin_credits/status', claim: '/trae/api/v2/ug/checkin_credits/claim', quota: '/trae/gtm/tob/api/v1/config/get_personal_quota', spent: '/trae/gtm/tob/api/v1/config/get_user_model_usage', core: '/trae/gtm/tob/api/v1/config/get_personal_core_data' }
export const APP_HEADERS = { 'content-type': 'application/json', 'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8', 'x-app-version': '0.1.69', 'x-app-version-code': '20260917', 'x-ide-version': '0.1.69', 'x-ide-version-code': '20260917', 'x-ide-version-type': 'stable', 'x-device-type': 'windows', 'x-system-type': 'Windows' }
export function fail(code) { throw Object.assign(new Error(code), { code }) }
const clone = v => structuredClone(v)
const finite = v => v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null
export const when = value => { if (typeof value === 'string' && /[-T:]/.test(value)) { const time = Date.parse(value); return Number.isFinite(time) ? time : null } const n = finite(value); return n === null || n <= 0 ? null : n < 1e12 ? Math.round(n * 1000) : Math.round(n) }
export const unwrap = value => value?.Result ?? value?.result ?? value?.data ?? value
export function assertUpstream(value) { const code = value?.code ?? value?.Code ?? value?.ResponseMetadata?.Error?.Code; if (code !== undefined && ![0, '0', '', 'Success'].includes(code)) fail([1001, 20101, 401].includes(Number(code)) ? 'TRAE_AUTH_EXPIRED' : [1005, 4008, 4011].includes(Number(code)) ? 'TRAE_QUOTA' : `TRAE_UPSTREAM_${String(code).replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)}`); return unwrap(value) }
export function selectOrigins(id, account = {}) {
  const site = SITES[id]; if (!site) fail('TRAE_PROVIDER_UNKNOWN')
  const enterprise = account.enterprise === true || account.enterprise === 'true' || account.apiOrigin === site.console
  const us = id === 'trae-global' && (/^US(?:[-_ ]|$)/i.test(account.region ?? '') || /coreva|api-us/.test(account.apiOrigin ?? account.authOrigin ?? ''))
  return { api: enterprise ? site.console : us ? site.us : site.api, auth: [site.auth, site.usPay].includes(account.authOrigin) ? account.authOrigin : site.auth, usage: enterprise ? site.console : id === 'trae-cn' ? site.auth : us ? site.usPay : site.pay, enterprise, region: id === 'trae-cn' ? 'CN' : us ? 'US' : 'SG' }
}
const checkin = { id: 'checkin', label: 'Daily check-in', kind: 'checkin', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: { type: 'object' }, idempotent: true, reentrant: false, sideEffects: ['claim-daily-credits'] }
export function descriptor(id) {
  const site = SITES[id]
  const methods = ['browser', 'enterprise-browser', 'import'].map(kind => ({ id: `${id}-${kind}`, label: kind === 'import' ? 'Import explicitly supplied Trae session' : `${site.name} ${kind === 'browser' ? 'personal' : 'enterprise'} browser sign-in`, kind: kind === 'import' ? 'manual' : 'browser', resumable: false, expiresInMs: 600000,
    inputSchema: kind === 'import' ? { type: 'object', properties: { token: { type: 'string' }, refreshToken: { type: 'string' }, userId: { type: 'string' }, region: { type: 'string', enum: ['CN', 'SG', 'US'] }, enterprise: { type: 'boolean' } }, required: ['token', 'refreshToken', 'userId'], additionalProperties: false } : { type: 'object', properties: {}, additionalProperties: false } }))
  return { id, name: site.name, regions: id === 'trae-cn' ? ['CN'] : ['SG', 'US'], plans: ['Free', 'Pro', 'Enterprise'], operationKinds: ['chat'], authMethods: methods, actions: id === 'trae-cn' ? [checkin] : [], evidence: { version: '0.2.60', source: 'npm:@magpie-community/opencode-trae-auth@0.2.60', verifiedAt: null } }
}
export function parseModels(answer, accountRef, origins, now) {
  const body = assertUpstream(answer), groups = body?.function_configs
  if (!Array.isArray(groups)) fail('TRAE_MODELS_UNREADABLE')
  const rows = []
  for (const group of groups) {
    if (!FUNCTIONS.includes(group?.function)) continue
    for (const model of group.config_info_list ?? []) {
      if (!model?.config_name || model.usage && model.usage !== 'chat_completion' || model.config_switch === false || model.status === false || accountRef.providerId === 'trae-global' && model.is_invisible_to_user === true) continue
      const enterprise = Number(model.config_source) === 2
      if (!enterprise && (model.is_custom_model || model.display_config?.is_custom_model || /^custom_model/i.test(model.config_name))) continue
      const details = model.model_detail_list ?? [], preferMax = model.display_config?.max_mode === true, detail = (preferMax ? details.find(d => /__max$/.test(d.model_name ?? '')) : undefined) ?? details.find(d => /__dev$/.test(d.model_name ?? '')) ?? details.find(d => d.model_name) ?? {}
      rows.push({ model, detail, functionName: group.function, enterprise })
    }
  }
  const presets = new Set(rows.filter(r => !r.enterprise).map(r => r.model.config_name)), selected = new Map()
  for (const row of rows) {
    const { model, detail, enterprise } = row
    const id = enterprise && presets.has(model.config_name) ? `${model.provider ?? detail.provider ?? 'enterprise'}//${model.config_name}` : model.config_name
    const rank = r => (r.functionName === 'chat_v3' ? 2 : 0) + (r.model.display_config?.max_mode === true && /__max$/.test(r.detail.model_name ?? '') ? 1 : 0)
    if (selected.has(id) && rank(selected.get(id)) >= rank(row)) continue
    selected.set(id, row)
  }
  return [...selected].map(([id, { model, detail, functionName, enterprise }]) => ({ id, name: model.display_config?.display_name ?? model.display_name ?? model.config_name, providerId: accountRef.providerId, accountRef: clone(accountRef), upstreamId: model.config_name,
    wire: 'trae-solo/1', operationKinds: ['chat'], region: origins.region, contextWindow: finite(model.display_config?.max_mode === true && /__max$/.test(detail.model_name ?? '') ? (model.context_window_tokens?.max ?? detail.prompt_max_tokens) : (model.context_window_tokens?.dev ?? detail.prompt_max_tokens)), maxOutput: finite(detail.max_tokens), inputModalities: (model.multimodal ?? model.display_config?.multimodal) === true ? ['text', 'image'] : ['text'], outputModalities: ['text'], tools: true,
    source: { version: '0.2.60', source: `${origins.api}${PATHS.models}`, verifiedAt: now }, extensions: { apiOrigin: origins.api, functionName, configName: model.config_name, modelName: detail.model_name ?? '', configSource: Number(model.config_source) || 1, provider: model.provider ?? detail.provider ?? '', maxOutput: finite(detail.max_tokens), contextWindow: finite(model.display_config?.max_mode === true && /__max$/.test(detail.model_name ?? '') ? (model.context_window_tokens?.max ?? detail.prompt_max_tokens) : (model.context_window_tokens?.dev ?? detail.prompt_max_tokens)), multimodal: (model.multimodal ?? model.display_config?.multimodal) === true, enterprise, maxMode: model.display_config?.max_mode === true && /__max$/.test(detail.model_name ?? ''), reasoning: model.reasoning_effort_config ?? null } }))
}

function contentParts(content, sees) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return (content ?? []).map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text }
    if (part.type === 'image_url') { if (!sees) fail('TRAE_MODEL_IMAGE_UNSUPPORTED'); return { type: 'image_url', image_url: typeof part.image_url === 'string' ? { url: part.image_url } : clone(part.image_url) } }
    fail('TRAE_CONTENT_UNSUPPORTED')
  })
}
export function soloBody(input, { modelId, sessionId, requestId, metadata = {} }) {
  const messages = []
  for (const message of input.messages ?? []) {
    const role = message.role === 'developer' ? 'system' : message.role
    if (!['system', 'user', 'assistant', 'tool'].includes(role)) fail('TRAE_ROLE_UNSUPPORTED')
    const content = contentParts(message.content, metadata.multimodal === true)
    const next = { role, content: content.length ? content : role === 'assistant' && message.tool_calls?.length ? null : [{ type: 'text', text: '(no output)' }] }
    if (role === 'tool') next.tool_call_id = message.tool_call_id
    if (message.tool_calls?.length) next.tool_calls = message.tool_calls.map(call => ({ id: call.id, type: 'function', function_call: { name: call.function.name, arguments: call.function.arguments ?? '{}' } }))
    if (role !== 'tool' && messages.at(-1)?.role === role && !next.tool_calls && !messages.at(-1).tool_calls) messages.at(-1).content.push(...(next.content ?? []))
    else messages.push(next)
  }
  const name = metadata.configName ?? modelId
  const body = { messages, function: FUNCTIONS.includes(metadata.functionName) ? metadata.functionName : 'chat_v3', config_name: name, model: name, stream: true, session_id: sessionId, request_id: requestId }
  if (metadata.modelName) body.model_name = metadata.modelName
  const max = finite(input.max_completion_tokens ?? input.max_tokens), most = finite(metadata.maxOutput)
  if ((max ?? most) > 0) body.max_tokens = most > 0 && max > 0 ? Math.min(max, most) : max ?? most
  if (metadata.maxMode === true && metadata.contextWindow) body.user_message_context = { model_info: { prompt_max_tokens: Math.max(0, metadata.contextWindow - (body.max_tokens || 0)) } }
  if (typeof input.temperature === 'number') body.temperature = input.temperature
  if (typeof input.reasoning_effort === 'string') body.reasoning_effort = input.reasoning_effort
  if (metadata.enterprise) { body.config_source = 2; body.is_custom_model = true; if (metadata.provider) body.provider = metadata.provider; body.enterprise_custom_hyper_params = { ...(body.max_tokens ? { max_tokens: body.max_tokens } : {}), ...(metadata.contextWindow ? { prompt_max_tokens: metadata.contextWindow } : {}), multimodal: metadata.multimodal === true } }
  if (Array.isArray(input.tools) && input.tool_choice !== 'none') body.tools = input.tools.map(tool => { const f = tool.function ?? tool; return { type: 'function', function: { name: f.name, description: f.description ?? '', parameters: typeof f.parameters === 'string' ? f.parameters : JSON.stringify(f.parameters ?? { type: 'object', properties: {} }) } } })
  if (input.tool_choice && input.tool_choice !== 'none') body.tool_choice = typeof input.tool_choice === 'string' ? input.tool_choice : input.tool_choice.function?.name ?? input.tool_choice.name ?? 'auto'
  return body
}
export function prepare(request, context = {}) {
  const id = request?.accountRef?.providerId, site = SITES[id]
  if (!site || request.accountRef.packageId !== 'trae' || context.accountRef && JSON.stringify(context.accountRef) !== JSON.stringify(request.accountRef)) fail('TRAE_ACCOUNT_SCOPE')
  if (request.kind !== 'chat' || !request.modelId || !request.extensions?.ofmCredentialRef) fail('TRAE_REQUEST_UNSUPPORTED')
  const metadata = request.extensions.ofmModelMetadata ?? {}
  const allowed = [site.api, site.us, site.console].filter(Boolean)
  const api = metadata.apiOrigin ?? site.api
  if (!allowed.includes(api)) fail('TRAE_ORIGIN_DENIED')
  return { requestId: request.requestId, transport: 'sse', url: api + PATHS.chat, method: 'POST', headers: { 'content-type': 'application/json' }, body: soloBody(request.input, { modelId: request.modelId, requestId: request.requestId, sessionId: request.sessionId ?? request.requestId, metadata }), credentialRef: clone(request.extensions.ofmCredentialRef), responseProtocol: 'openai-chat' }
}
export function usageFromPages(accountRef, origins, pages, now) {
  const snapshot = { accountRef: clone(accountRef), fetchedAt: now, state: 'unknown', windows: [], plan: origins.enterprise ? 'Enterprise' : null, credits: null, calls: null }
  if (origins.enterprise) {
    const quota = assertUpstream(pages.quota), spent = assertUpstream(pages.spent), core = assertUpstream(pages.core)
    const limit = finite(quota?.user_model_quota?.seat_pool_currency_quota)
    const list = spent?.user_usage_list, uid = quota?.user_model_quota?.user_id
    let used = null
    if (Array.isArray(list)) { const seats = uid != null ? list.filter(s => String(s.user_id) === String(uid)) : new Set(list.map(s => s.user_id)).size <= 1 ? list : null; if (seats?.length) { const costs = seats.flatMap(s => s.in_seat_detail?.chat_usage_details ?? []).map(m => finite(m.total_cost_currency)); if (costs.every(n => n !== null)) used = costs.reduce((a, b) => a + b, 0) } }
    if (limit !== null) snapshot.windows.push({ id: 'seat', state: used === null ? 'unknown' : 'known', unit: 'currency', currency: accountRef.providerId === 'trae-cn' ? 'CNY' : 'USD', used, limit: limit < 0 || limit >= 1e9 ? null : limit, remaining: used === null || limit < 0 || limit >= 1e9 ? null : Math.max(0, limit - used), resetsAt: when(core?.Data?.ResetTime) })
  } else {
    const data = assertUpstream(pages.usage), packs = data?.user_entitlement_pack_list
    if (Array.isArray(packs) && packs.length) {
      const cn = accountRef.providerId === 'trae-cn'
      const measures = packs.map(p => { const q = p.entitlement_base_info?.quota ?? {}, u = p.usage ?? {}; const limit = cn ? finite(q.credits_limit) : finite(q.basic_usage_limit) === null ? null : finite(q.basic_usage_limit) + (finite(q.bonus_usage_limit) ?? 0); const used = cn ? finite(u.credits_amount) : finite(u.basic_usage_amount) === null ? null : finite(u.basic_usage_amount) + (finite(u.bonus_usage_amount) ?? 0); return { limit, used, end: when(p.entitlement_base_info?.end_time) } })
      const knownLimit = measures.every(m => m.limit !== null), knownUsed = measures.every(m => m.used !== null), unlimited = measures.some(m => m.limit < 0)
      const limit = knownLimit && !unlimited ? measures.reduce((a, m) => a + m.limit, 0) : null, used = knownUsed ? measures.reduce((a, m) => a + m.used, 0) : null
      snapshot.plan = cn ? data.is_credits_billing ? 'Credits' : 'Free' : String(packs[0].display_desc ?? 'Free')
      snapshot.windows.push({ id: cn ? 'credits' : 'dollar-usage', state: used === null || limit === null ? 'unknown' : 'known', unit: cn ? 'credits' : 'currency', ...(cn ? {} : { currency: 'USD' }), used, limit, remaining: used === null || limit === null ? null : Math.max(0, limit - used), resetsAt: measures.map(m => m.end).filter(t => t > now).sort((a, b) => a - b)[0] ?? null })
      if (cn) snapshot.credits = snapshot.windows[0].remaining
    }
  }
  snapshot.state = snapshot.windows.length && snapshot.windows.every(w => w.state === 'known') ? 'known' : 'unknown'; return snapshot
}
