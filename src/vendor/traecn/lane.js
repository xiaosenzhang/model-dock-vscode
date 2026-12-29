/**
 * Trae CN (trae.cn) — direct lane with browser authorization login.
 *
 * Registers the "safe_trae-cn" provider with VS Code. Sign-in is Trae's own
 * browser authorization flow: the authorization page redirects back to a
 * loopback callback (http://127.0.0.1:<port>/authorize), which carries
 * the account's Cloud-IDE-JWT + refresh token. Tokens live only in this
 * plugin's data dir (<dataDir>/.trae-cn-auth.json, 0600).
 *
 * The wire protocol (SOLO SSE translation + model catalog parsing) is vendored
 * from the MIT-licensed OFM Trae API 3 provider under ./vendor.
 *
 * Adapted from dsh-model-dock/traecn-direct (MIT) for the VS Code extension.
 */
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  APP_HEADERS, FUNCTIONS, PATHS, SITES, assertUpstream, fail, parseModels, selectOrigins, soloBody,
} from './vendor/protocol.js'
import { transformSoloStream } from './vendor/stream.js'
import { decodeAnthropic } from './sse.js'
import { readJsonFile, writeJsonAtomic } from '../workbuddy/auth.js'

export const name = 'llm-traecn-direct'
export const inject = ['llm']

// Kept as literals (not imported from lib/ids.js): a live HMR replacement of
// this row may run beside an already-cached copy of ids.js from before the
// route was added, which would make PROVIDER_IDS.traeCn undefined.
export const TRAECN_PROVIDER_ID = 'safe_trae-cn'
export const TRAECN_MODEL_IDENTITY = 'safe_trae-cn'

/**
 * Authorization entry points for the two Trae CN account kinds. The consumer
 * page (`www.trae.cn/authorization`) is the personal lane; the enterprise
 * console accepts the same IDE callback params and returns the tenant host.
 */
export const TRAE_CN_AUTHORIZE_HOSTS = Object.freeze({
  personal: SITES['trae-cn'].web,
  enterprise: SITES['trae-cn'].console,
})

const SITE_ID = 'trae-cn'
const SITE = SITES[SITE_ID]
const AUTH_FILENAME = '.trae-cn-auth.json'
const SETTINGS_FILENAME = '.trae-cn-settings.json'
const CATALOG_FILENAME = '.trae-cn-catalog.json'

const STATUS_PATH = '/plugins/dsh-model-dock/traecn/status'
const LOGIN_PATH = '/plugins/dsh-model-dock/traecn/login'
const MODELS_PATH = '/plugins/dsh-model-dock/traecn/models'
const RESTART_PATH = '/plugins/dsh-model-dock/traecn/restart'

const CATALOG_REFRESH_MS = 30 * 60 * 1000
const CATALOG_STALE_MS = 5 * 60 * 1000
const CATALOG_RETRY_MS = 60 * 1000
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const REFRESH_LEAD_MS = 2 * 60 * 1000
const MAX_BODY_BYTES = 32 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 30_000

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function safeMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function when(value) {
  if (value === undefined || value === null || value === '') return 0
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    const t = Date.parse(value)
    return Number.isFinite(t) ? t : 0
  }
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1] ?? '', 'base64url').toString('utf8'))
    return when(payload?.exp)
  } catch {
    return 0
  }
}

function parseJsonValue(value, fallback = {}) {
  if (value && typeof value === 'object') return value
  try {
    const parsed = JSON.parse(String(value ?? ''))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function unwrapResult(body) {
  if (!body || typeof body !== 'object') return {}
  let value = body.Result ?? body.result ?? body.data ?? body
  if (typeof value === 'string') value = parseJsonValue(value)
  return value && typeof value === 'object' ? value : {}
}

/** One loopback page for the browser after the authorization redirect. */
function callbackPage(ok, title, text) {
  const esc = s => String(s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c])
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + esc(title) + '</title>'
    + '<style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#222}'
    + '@media(prefers-color-scheme:dark){body{background:#1c1c1c;color:#eee}}main{max-width:420px;padding:24px}h1{font-size:20px;margin:0 0 8px}p{margin:0;opacity:.75}'
    + '.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px;background:' + (ok ? '#2a9d58' : '#d1453b') + '}</style>'
    + '<main><h1><span class="dot"></span>' + esc(title) + '</h1><p>' + esc(text) + '</p></main>'
}

// ---------------------------------------------------------------------------
// device + reasoning helpers
// ---------------------------------------------------------------------------

function newDevice() {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const deviceId = Array.from({ length: 16 }, (_, i) => (i === 0 ? randomInt(1, 10) : randomInt(0, 10))).join('')
  return {
    deviceId,
    machineId: randomBytes(16).toString('hex'),
    devicePrivateKey: pair.privateKey,
    devicePublicKey: pair.publicKey,
  }
}

const EFFORT_TO_PI = {
  light: 'low',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  max: 'max',
}
const EFFORT_RANK = { light: 1, minimal: 2, low: 3, medium: 4, high: 5, xhigh: 6, extra_high: 7, max: 8 }

/**
 * Normalize Trae's per-model reasoning_effort_config into the pi-ai thinking
 * levels the adapter knows, keeping a wire map (pi level -> Trae option).
 */
function normalizeReasoning(config) {
  if (!config || typeof config !== 'object') return undefined
  const supportThinking = config.support_thinking ?? config.supportThinking
  if (supportThinking === false) return undefined
  const options = Array.isArray(config.options)
    ? config.options.map(o => (typeof o === 'string' ? o : o?.openclawLevel ?? o?.level ?? '')).filter(o => typeof o === 'string' && o !== '')
    : []
  if (options.length === 0) return undefined
  const wireMap = {}
  // exact pi-ai spellings first, then aliases (light/minimal -> low, extra_high -> xhigh)
  for (const opt of options) {
    const key = opt.toLowerCase()
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(key) && !(key in wireMap)) wireMap[key] = opt
  }
  for (const opt of options) {
    const key = opt.toLowerCase()
    const norm = EFFORT_TO_PI[key]
    if (norm && !(norm in wireMap)) wireMap[norm] = opt
  }
  const supportedEfforts = ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => level in wireMap)
  if (supportedEfforts.length === 0) return undefined
  const declared = config.default_level ?? config.defaultLevel
  let defaultEffort
  if (typeof declared === 'string' && declared !== '') {
    const norm = EFFORT_TO_PI[declared.toLowerCase()]
    if (norm && supportedEfforts.includes(norm)) defaultEffort = norm
  }
  if (defaultEffort === undefined) {
    let best = -1
    for (const opt of options) {
      const rank = EFFORT_RANK[opt.toLowerCase()] ?? 0
      if (rank > best) {
        best = rank
        const norm = EFFORT_TO_PI[opt.toLowerCase()]
        if (norm) defaultEffort = norm
      }
    }
  }
  return {
    supports: true,
    supportedEfforts,
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    wireMap,
  }
}

const REMOTE_MODEL_BUCKETS = ['solo_agent_remote', 'builder_v3']
const REMOTE_MODELS_BASE = 'https://trae-api-cn.mchost.guru/api/remote/v1/models'
const REMOTE_MODEL_HEADERS = {
  'X-Trae-Client-Type': 'web',
  'X-Preferenced-Language': 'zh-CN',
  'x-user-region': 'CN',
  Origin: 'https://solo.trae.cn',
  Referer: 'https://solo.trae.cn/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
}

function parseRemoteFeatures(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  return {}
}

function remoteRateOf(model) {
  const features = parseRemoteFeatures(model?.features)
  const consumption = features?.consumption_rate
  if (consumption?.enable !== true) return undefined
  const rate = Number(consumption?.data?.rate)
  return Number.isFinite(rate) ? rate : undefined
}

async function fetchRemoteRates(credential) {
  const headers = {
    ...REMOTE_MODEL_HEADERS,
    Authorization: 'Cloud-IDE-JWT ' + credential.accessToken,
    'Content-Type': 'application/json',
  }
  const buckets = await Promise.all(REMOTE_MODEL_BUCKETS.map(async fn => {
    try {
      const res = await fetch(REMOTE_MODELS_BASE + '?functions=' + encodeURIComponent(fn) + '&show_custom_model=true', {
        headers,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      if (!res.ok) return []
      const doc = await res.json()
      const data = doc?.data
      if (Array.isArray(data)) return data
      if (Array.isArray(data?.list)) return data.list.flatMap(group => Array.isArray(group?.models) ? group.models : [])
      return []
    } catch { return [] }
  }))
  const rows = []
  for (const model of buckets.flat()) {
    const name = String(model?.name ?? model?.config_name ?? '')
    const rate = remoteRateOf(model)
    if (name === '' || rate === undefined) continue
    rows.push({ name, display: String(model?.display_name ?? model?.display_model_name ?? ''), rate })
  }
  return rows
}

function attachRemoteRates(parsed, remoteRows) {
  const byName = new Map(remoteRows.map(row => [row.name.toLowerCase(), row]))
  const used = new Set()
  const rates = new Map()
  for (const model of parsed) {
    const hit = byName.get(String(model.id).toLowerCase()) ?? byName.get(String(model.name).toLowerCase())
    if (hit !== undefined) {
      rates.set(model.id, hit.rate)
      used.add(hit.name.toLowerCase())
    }
  }
  for (const model of parsed) {
    if (rates.has(model.id)) continue
    const names = [String(model.name).toLowerCase(), String(model.id).toLowerCase()]
    const candidates = remoteRows.filter(row => !used.has(row.name.toLowerCase()) && row.display !== '' && names.includes(row.display.toLowerCase()))
    if (candidates.length === 1) {
      rates.set(model.id, candidates[0].rate)
      used.add(candidates[0].name.toLowerCase())
    }
  }
  return rates
}

/** Convert one parsed Trae model descriptor into the row the adapter reads. */
function toCatalogRow(model) {
  const ext = model.extensions ?? {}
  const contextWindow = Number.isFinite(model.contextWindow) && model.contextWindow >= 4096
    ? Math.min(model.contextWindow, 4_000_000)
    : 128_000
  const maxTokens = Number.isFinite(model.maxOutput) && model.maxOutput >= 256
    ? Math.max(256, Math.min(32_768, Math.floor(model.maxOutput)))
    : Math.max(1024, Math.min(32_768, Math.floor(contextWindow / 4)))
  const supportsImages = Array.isArray(model.inputModalities) && model.inputModalities.includes('image')
  const reasoning = normalizeReasoning(ext.reasoning)
  const rate = Number.isFinite(model.rate) ? model.rate : undefined
  const free = rate === 0
  return {
    id: model.id,
    name: model.name || model.id,
    upstreamId: model.upstreamId || ext.configName || model.id,
    contextWindow,
    maxTokens,
    supportsImages,
    inputModalities: supportsImages ? ['text', 'image'] : ['text'],
    billing: { free, ...(rate !== undefined && !free ? { credits: 'x' + Number(rate).toFixed(2) } : {}) },
    ...(reasoning === undefined ? {} : { reasoning }),
    metadata: {
      apiOrigin: ext.apiOrigin,
      functionName: ext.functionName,
      configName: ext.configName,
      modelName: ext.modelName ?? '',
      maxOutput: ext.maxOutput ?? undefined,
      multimodal: ext.multimodal === true,
      enterprise: ext.enterprise === true,
      provider: ext.provider ?? '',
      contextWindow,
      maxMode: ext.maxMode === true,
    },
  }
}

// ---------------------------------------------------------------------------
// lane
// ---------------------------------------------------------------------------

/**
 * Create the Trae CN lane (in-process, no desktop app required).
 */
export function createTraeCnLane(options = {}) {
  if (typeof options.dataDir !== 'string' || options.dataDir === '') throw new Error('Trae CN dataDir is required')
  const dataDir = options.dataDir
  const stateDir = options.stateDir ?? dataDir
  const log = options.log ?? (() => {})
  const onChange = options.onChange ?? (() => {})
  const authPath = join(dataDir, AUTH_FILENAME)
  const settingsPath = join(dataDir, SETTINGS_FILENAME)
  const catalogPath = join(stateDir, CATALOG_FILENAME)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  // ---- credential store ---------------------------------------------------
  const read = () => {
    const doc = readJsonFile(authPath)
    if (!doc || typeof doc.accessToken !== 'string' || doc.accessToken === '' || typeof doc.refreshToken !== 'string' || doc.refreshToken === '') return undefined
    return doc
  }
  const save = credential => {
    writeJsonAtomic(authPath, { version: 1, ...credential })
  }
  const clear = () => {
    try { rmSync(authPath, { force: true }) } catch { /* already gone */ }
  }

  // ---- settings (disabled models) ----------------------------------------
  const readDisabled = () => {
    const saved = readJsonFile(settingsPath)
    return new Set(Array.isArray(saved?.disabledModels) ? saved.disabledModels.filter(id => typeof id === 'string') : [])
  }
  let disabled = readDisabled()
  const saveSettings = () => {
    try {
      writeJsonAtomic(settingsPath, { version: 1, disabledModels: [...disabled] })
    } catch (error) {
      log('[trae-cn] 保存模型开关失败：' + safeMessage(error))
    }
  }

  // ---- runtime state ------------------------------------------------------
  let models = []
  let catalogSource = 'none'
  let catalogFetchedAt = 0
  let catalogAttemptAt = 0
  let catalogError
  let catalogPromise
  let lastError
  let refreshing
  let loginAttempt
  let closed = false

  // Seed from the last saved catalog so a restart shows the same roster.
  const seedFromSavedCatalog = () => {
    const saved = readJsonFile(catalogPath)
    if (saved && Array.isArray(saved.models) && saved.models.length > 0) {
      models = saved.models
      catalogSource = 'saved'
      catalogFetchedAt = Number(saved.fetchedAtMs) || 0
    }
  }
  const saveCatalog = () => {
    try {
      writeJsonAtomic(catalogPath, { version: 1, fetchedAtMs: catalogFetchedAt, models })
    } catch (error) {
      log('[trae-cn] 保存目录失败：' + safeMessage(error))
    }
  }
  seedFromSavedCatalog()

  const publicIdOf = row => row.id
  const enabledModels = () => models.filter(row => !disabled.has(publicIdOf(row)))

  const catalog = {
    current: () => enabledModels().map(row => ({
      id: row.id,
      name: row.name,
      contextWindow: row.contextWindow,
      maxTokens: row.maxTokens,
      supportsImages: row.supportsImages === true,
      inputModalities: row.inputModalities,
      billing: row.billing ?? { free: false },
      ...(row.reasoning === undefined ? {} : { reasoning: row.reasoning }),
    })),
  }

  // ---- upstream calls -----------------------------------------------------
  const ideHeaders = (credential, extra = {}) => ({
    ...APP_HEADERS,
    authorization: 'Cloud-IDE-JWT ' + credential.accessToken,
    'x-device-id': credential.deviceId,
    'x-machine-id': credential.machineId,
    'x-uid': String(credential.userId ?? ''),
    'x-request-id': randomBytes(16).toString('hex'),
    'x-cloudide-token': credential.accessToken,
    'x-ide-token': credential.accessToken,
    ...extra,
  })

  const postJson = async (url, body, headers, signal) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    const text = await res.text()
    let parsed
    try { parsed = JSON.parse(text) } catch { parsed = undefined }
    return { status: res.status, ok: res.ok, body: parsed, text }
  }

  const isAuthError = error => error?.code === 'TRAE_AUTH_EXPIRED' || /expired|401|1001|20101/i.test(safeMessage(error))

  const upstreamCode = body => {
    if (!body || typeof body !== 'object') return undefined
    return body.code ?? body.Code ?? body.ResponseMetadata?.Error?.Code
  }
  const isAuthCode = code => [1001, 20101, 401].includes(Number(code))
  const isQuotaCode = code => [1005, 4008, 4011, 4245].includes(Number(code))

  /** Renew the JWT. Device-bound exchange first (Trae CN's own clients), then the generic one. */
  const renew = async credential => {
    const path = PATHS.deviceExchange
    let result
    let lastFailure
    for (const client of [{ id: 'en1oxy7wnw8j9n', platform: 'SOLO_PC', version: '0.1.64' }, { id: SITE.client, platform: 'IDE_PC', version: '3.3.99' }]) {
      const at = Math.floor(Date.now() / 1000)
      const nonce = randomBytes(16).toString('hex')
      const proofText = ['POST', path, client.id, credential.refreshToken, String(at), nonce].join('\n')
      let signature
      try {
        signature = sign('sha256', Buffer.from(proofText), credential.devicePrivateKey).toString('base64')
      } catch (error) {
        lastFailure = error
        continue
      }
      const body = {
        ClientID: client.id,
        ClientSecret: '',
        RefreshToken: credential.refreshToken,
        DeviceInfo: {
          DeviceID: credential.deviceId,
          MachineID: credential.machineId,
          PlatformCode: client.platform,
          DeviceType: 'PC',
          DeviceName: '',
          DeviceModel: '',
          ClientVersion: client.version,
          DevicePublicKey: credential.devicePublicKey,
          OSInfo: 'Windows',
        },
        DeviceProof: { Signature: signature, Timestamp: at, Nonce: nonce },
        IDEVersion: client.version,
      }
      try {
        const res = await postJson(SITE.auth + path, body, { authorization: 'Cloud-IDE-JWT ' + credential.accessToken })
        const resultBody = unwrapResult(res.body)
        if (res.ok && (resultBody.Token ?? resultBody.token)) { result = resultBody; break }
        lastFailure = new Error('device exchange refused: HTTP ' + res.status + ' ' + (upstreamCode(res.body) ?? ''))
      } catch (error) {
        lastFailure = error
      }
    }
    if (result === undefined) {
      try {
        const res = await postJson(SITE.auth + PATHS.exchange, {
          ClientID: credential.clientId ?? SITE.client,
          RefreshToken: credential.refreshToken,
          ClientSecret: '-',
          UserID: '',
        }, {})
        const resultBody = unwrapResult(res.body)
        if (res.ok && (resultBody.Token ?? resultBody.token)) result = resultBody
        else lastFailure = new Error('exchange refused: HTTP ' + res.status + ' ' + (upstreamCode(res.body) ?? ''))
      } catch (error) {
        lastFailure = error
      }
    }
    if (result === undefined) throw lastFailure ?? new Error('Trae CN token 续期失败')
    const token = String(result.Token ?? result.token)
    const info = parseJsonValue(result.UserInfo ?? result.userInfo)
    const refreshToken = String(result.RefreshToken ?? result.refreshToken ?? credential.refreshToken)
    const expiresAt = when(result.TokenExpireAt ?? result.tokenExpireAt) || jwtExpiry(token) || Date.now() + 24 * 3600 * 1000
    const next = {
      ...credential,
      accessToken: token,
      refreshToken,
      expiresAt,
      ...(info.UserID || info.userId ? { userId: String(info.UserID ?? info.userId) } : {}),
      ...(info.ScreenName || info.screenName ? { nickname: String(info.ScreenName ?? info.screenName) } : {}),
      updatedAt: Date.now(),
    }
    save(next)
    return next
  }

  const ensureFresh = async credential => {
    if (credential === undefined) throw new Error('Trae CN 未登录：请运行「模型坞：登录…」选择 Trae CN 完成浏览器授权')
    const expiresAt = credential.expiresAt || jwtExpiry(credential.accessToken)
    if (expiresAt && expiresAt - Date.now() > REFRESH_LEAD_MS) return credential
    if (refreshing !== undefined) return refreshing
    refreshing = (async () => {
      try {
        return await renew(credential)
      } catch (error) {
        log('[trae-cn] token 续期失败：' + safeMessage(error))
        if (expiresAt && expiresAt > Date.now() + 30_000) return credential
        throw error
      } finally {
        refreshing = undefined
      }
    })()
    return refreshing
  }

  const fetchModels = async credential => {
    const origins = selectOrigins(SITE_ID, { enterprise: credential.enterprise === true || credential.enterprise === 'true', apiOrigin: credential.apiOrigin, region: 'CN' })
    const body = {
      functions: FUNCTIONS,
      agent_type: '',
      current_config_info: { config_name: '', is_custom_model: false },
      mode_type: 0,
      access_type: 0,
      ab_force_vids: '',
      ab_autotest_advanced_mode: 0,
      show_custom_model: true,
    }
    const res = await postJson(origins.api + PATHS.models, body, ideHeaders(credential))
    if (res.status === 401 || isAuthCode(upstreamCode(res.body))) fail('TRAE_AUTH_EXPIRED')
    if (!res.ok) throw new Error('模型目录请求失败（HTTP ' + res.status + '）')
    let answer = unwrapResult(res.body)
    if (!Array.isArray(answer?.function_configs) && Array.isArray(answer?.data?.function_configs)) answer = { function_configs: answer.data.function_configs }
    if (!Array.isArray(answer?.function_configs)) {
      const groups = []
      for (const fn of FUNCTIONS) {
        try {
          const one = await postJson(origins.api + PATHS.model, { function: fn, config_names: null, need_prompt: false, current_config_info: null, poly_prompt: true, mode_type: null, agent_type: null }, ideHeaders(credential))
          if (one.status === 401 || isAuthCode(upstreamCode(one.body))) fail('TRAE_AUTH_EXPIRED')
          const data = assertUpstream(one.body)
          if (Array.isArray(data?.config_info_list)) groups.push({ function: fn, config_info_list: data.config_info_list })
        } catch (error) {
          if (error?.code === 'TRAE_AUTH_EXPIRED') throw error
        }
      }
      answer = { function_configs: groups }
    }
    const accountRef = { packageId: 'trae', providerId: SITE_ID, accountId: String(credential.userId || 'default') }
    const parsed = parseModels(answer, accountRef, origins, Date.now())
    const remoteRows = await fetchRemoteRates(credential)
    const rates = attachRemoteRates(parsed, remoteRows)
    return parsed.map(row => toCatalogRow({ ...row, rate: rates.get(row.id) })).filter(row => row.id !== '')
  }

  const refreshCatalog = (opts = {}) => {
    const now = Date.now()
    const fresh = catalogFetchedAt !== 0 && now - catalogFetchedAt <= CATALOG_STALE_MS
    const recentlyTried = catalogAttemptAt !== 0 && now - catalogAttemptAt < CATALOG_RETRY_MS
    if (opts.force !== true && (fresh || recentlyTried)) return Promise.resolve(models)
    if (catalogPromise !== undefined) return catalogPromise
    catalogAttemptAt = now
    catalogPromise = (async () => {
      try {
        let credential = read()
        if (credential === undefined) throw new Error('未登录 Trae CN')
        credential = await ensureFresh(credential)
        let rows
        try {
          rows = await fetchModels(credential)
        } catch (error) {
          if (error?.code !== 'TRAE_AUTH_EXPIRED') throw error
          credential = await renew(credential)
          rows = await fetchModels(credential)
        }
        if (rows.length === 0) throw new Error('上游没有返回可用模型')
        models = rows
        catalogSource = 'live'
        catalogFetchedAt = Date.now()
        catalogError = undefined
        lastError = undefined
        saveCatalog()
        onChange()
        log('[trae-cn] 模型目录已更新：' + rows.map(r => r.id).join(', '))
        return models
      } catch (error) {
        catalogError = safeMessage(error)
        lastError = isAuthError(error) ? 'Trae CN 登录已过期，请重新登录：' + catalogError : undefined
        log('[trae-cn] 模型目录拉取失败，继续使用上一份目录：' + catalogError)
        return models
      } finally {
        catalogPromise = undefined
      }
    })()
    return catalogPromise
  }

  // ---- loopback shim (OpenAI-compatible) ----------------------------------
  let secret = randomBytes(32).toString('hex')
  let port = 0
  let server

  const readBody = async req => {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > MAX_BODY_BYTES) throw Object.assign(new Error('request body too large'), { statusCode: 413 })
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  const writeJson = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  }
  const writeOpenAIError = (res, status, type, message) => {
    writeJson(res, status, { error: { message, type, code: type } })
  }

  const sanitizeMessages = (messages, row) => {
    const sees = row.metadata?.multimodal === true && row.supportsImages === true
    return (Array.isArray(messages) ? messages : []).map(message => {
      const role = message?.role === 'developer' ? 'system' : message?.role
      const next = { role }
      if (message?.tool_call_id !== undefined) next.tool_call_id = message.tool_call_id
      if (message?.name !== undefined) next.name = message.name
      if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) next.tool_calls = message.tool_calls
      let content = message?.content
      if (Array.isArray(content)) {
        const parts = []
        for (const part of content) {
          if (typeof part === 'string') { if (part) parts.push({ type: 'text', text: part }); continue }
          if (!part || typeof part !== 'object') continue
          const type = part.type
          if (type === 'text' || type === 'input_text') {
            if (typeof part.text === 'string' && part.text !== '') parts.push({ type: 'text', text: part.text })
            continue
          }
          if (type === 'image_url' || type === 'input_image') {
            if (sees) {
              const imageUrl = typeof part.image_url === 'string' ? { url: part.image_url } : part.image_url?.url ? part.image_url : { url: part.url ?? part.data }
              if (imageUrl?.url) parts.push({ type: 'image_url', image_url: imageUrl })
            } else {
              parts.push({ type: 'text', text: '[image omitted: this model does not accept image input]' })
            }
            continue
          }
          if (type === 'reasoning' || type === 'thinking' || type === 'redacted_thinking') continue
          if (typeof part.text === 'string' && part.text !== '') parts.push({ type: 'text', text: part.text })
          else if (typeof part.content === 'string' && part.content !== '') parts.push({ type: 'text', text: part.content })
        }
        content = parts
      } else if (typeof content !== 'string' && content !== null && content !== undefined) {
        content = String(content)
      }
      next.content = content
      return next
    })
  }

  const buildUpstreamBody = (body, row, credential, sessionHeader) => {
    const messages = sanitizeMessages(body.messages, row)
    const input = { ...body, messages }
    if (typeof input.reasoning_effort === 'string') {
      const wire = row.reasoning?.wireMap?.[input.reasoning_effort]
      if (wire !== undefined) input.reasoning_effort = wire
      else delete input.reasoning_effort
    } else {
      delete input.reasoning_effort
    }
    delete input.reasoning
    const requestId = randomUUID()
    const rawSession = typeof sessionHeader === 'string' && sessionHeader !== '' ? sessionHeader : requestId
    const sessionId = createHash('sha256').update([credential.machineId, String(credential.userId ?? 'account'), rawSession].join(':')).digest('hex')
    const metadata = { ...row.metadata, configName: row.metadata?.configName ?? row.id }
    return soloBody(input, { modelId: row.id, sessionId, requestId, metadata })
  }

  const handleChat = async (req, res) => {
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      writeOpenAIError(res, error?.statusCode === 413 ? 413 : 400, 'invalid_request_error', safeMessage(error))
      return
    }
    let body
    try {
      body = JSON.parse(raw === '' ? '{}' : raw)
    } catch {
      writeOpenAIError(res, 400, 'invalid_request_error', 'request body is not valid JSON')
      return
    }
    const requestedId = typeof body.model === 'string' ? body.model : ''
    const row = enabledModels().find(m => m.id === requestedId)
    if (row === undefined) {
      writeOpenAIError(res, 404, 'model_not_found', 'Trae CN 模型不可用：' + (requestedId || '(empty)'))
      return
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      writeOpenAIError(res, 400, 'invalid_request_error', 'messages is required')
      return
    }
    let credential
    try {
      credential = await ensureFresh(read())
    } catch (error) {
      writeOpenAIError(res, 401, 'not_signed_in', safeMessage(error))
      return
    }
    const controller = new AbortController()
    const onClose = () => controller.abort()
    res.on('close', onClose)
    const origin = selectOrigins(SITE_ID, { enterprise: credential.enterprise === true || credential.enterprise === 'true', apiOrigin: credential.apiOrigin, region: 'CN' })
    try {
      const upstreamBody = buildUpstreamBody(body, row, credential, req.headers['x-session-affinity'])
      const response = await fetch(origin.api + PATHS.chat, {
        method: 'POST',
        headers: ideHeaders(credential, { accept: 'text/event-stream' }),
        body: JSON.stringify(upstreamBody),
        signal: controller.signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const parsed = parseJsonValue(text)
        const code = upstreamCode(parsed)
        const message = parsed?.message ?? parsed?.Message ?? parsed?.ResponseMetadata?.Error?.Message ?? text.slice(0, 300)
        const status = isAuthCode(code) || response.status === 401 ? 401 : isQuotaCode(code) ? 429 : 502
        writeOpenAIError(res, status, isAuthCode(code) ? 'not_signed_in' : isQuotaCode(code) ? 'rate_limit_error' : 'api_error', 'Trae CN 上游错误（HTTP ' + response.status + (code !== undefined ? ' / code ' + code : '') + '）：' + message)
        return
      }
      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.includes('event-stream')) {
        const text = await response.text().catch(() => '')
        writeOpenAIError(res, 502, 'api_error', 'Trae CN 上游返回了非流式响应：' + text.slice(0, 300))
        return
      }
      if (!response.body) {
        writeOpenAIError(res, 502, 'api_error', 'Trae CN 上游返回了空响应')
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const requestId = randomUUID()
      const bytes = (async function* () {
        const reader = response.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) yield value
          }
        } finally {
          try { reader.releaseLock() } catch { /* already released */ }
        }
      })()
      try {
        for await (const chunk of transformSoloStream(bytes, { signal: controller.signal, requestId, adapters: { sse: { decodeAnthropic } } })) {
          if (res.writableEnded || res.destroyed) break
          res.write(chunk)
        }
      } catch (error) {
        if (!controller.signal.aborted && !res.writableEnded) {
          const message = safeMessage(error)
          const friendly = error?.code === 'TRAE_QUOTA' ? 'Trae CN 额度不足或该模型不在当前套餐内' : 'Trae CN 流式响应中断：' + message
          res.write('data: ' + JSON.stringify({ error: { message: friendly, type: 'api_error' } }) + '\n\n')
          res.write('data: [DONE]\n\n')
        }
      } finally {
        if (!res.writableEnded) res.end()
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (!res.headersSent) writeOpenAIError(res, 502, 'api_error', 'Trae CN 请求失败：' + safeMessage(error))
      else if (!res.writableEnded) res.end()
    } finally {
      res.removeListener('close', onClose)
    }
  }

  const handler = (req, res) => {
    const host = String(req.headers.host ?? '')
    if (!/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i.test(host)) {
      writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
      return
    }
    const originHeader = req.headers.origin
    if (originHeader !== undefined && !/^https?:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i.test(String(originHeader))) {
      writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.replace(/\/+$/, '') || '/'
    const auth = String(req.headers.authorization ?? '')
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    let authorized = false
    if (match !== null) {
      const presented = Buffer.from(match[1])
      const expected = Buffer.from(secret)
      authorized = presented.length === expected.length && timingSafeEqual(presented, expected)
    }
    if (!authorized) {
      writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
      return
    }
    if (req.method === 'GET' && url === '/healthz') { writeJson(res, 200, { ok: true }); return }
    if (req.method === 'GET' && (url === '/v1/models' || url === '/models')) {
      writeJson(res, 200, { object: 'list', data: enabledModels().map(row => ({ id: row.id, object: 'model', created: 0, owned_by: 'trae-cn' })) })
      return
    }
    if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/chat/completions')) {
      void handleChat(req, res)
      return
    }
    writeOpenAIError(res, 404, 'not_found', 'no such route: ' + req.method + ' ' + url)
  }

  const listen = async () => {
    if (server !== undefined) {
      await new Promise(resolve => server.close(() => resolve()))
      server.closeAllConnections?.()
    }
    secret = randomBytes(32).toString('hex')
    const next = createServer((req, res) => {
      try {
        handler(req, res)
      } catch (error) {
        if (!res.headersSent) writeOpenAIError(res, 500, 'api_error', 'Trae CN shim error: ' + safeMessage(error))
        else if (!res.writableEnded) res.end()
      }
    })
    await new Promise((resolve, reject) => {
      next.once('error', reject)
      next.listen(0, '127.0.0.1', () => { next.off('error', reject); resolve() })
    })
    server = next
    port = server.address().port
  }

  // ---- browser authorization login ----------------------------------------
  const finishedLogins = new Map()
  const closeLoginAttempt = (attempt, replaced = false) => {
    if (!attempt) return
    attempt.done = true
    if (attempt.timer) clearTimeout(attempt.timer)
    try { attempt.server.close() } catch { /* already closed */ }
    attempt.server.closeAllConnections?.()
    if (loginAttempt === attempt) loginAttempt = undefined
    const result = attempt.result
    if (result.status === 'pending' && replaced) {
      finishedLogins.set(attempt.state, { status: 'error', error: '已发起新的登录，本次授权已作废' })
    } else if (result.status !== 'pending') {
      finishedLogins.set(attempt.state, result)
    }
    if (finishedLogins.size > 8) {
      const oldest = finishedLogins.keys().next().value
      finishedLogins.delete(oldest)
    }
  }

  const finalizeLogin = async (attempt, query) => {
    try {
      const jwt = parseJsonValue(query.get('userJwt'))
      const info = parseJsonValue(query.get('userInfo'))
      const accessToken = jwt.Token ?? jwt.token
      const refreshToken = jwt.RefreshToken ?? jwt.refreshToken ?? query.get('refreshToken')
      if (typeof accessToken !== 'string' || accessToken === '' || typeof refreshToken !== 'string' || refreshToken === '') {
        throw new Error('Trae CN 授权回调缺少令牌')
      }
      // The enterprise console returns Api/Console/Core host hints in the callback
      // (host / consoleHost / coreHost). Detect the enterprise lane from any of
      // them so enterprise tokens keep hitting the enterprise API origin.
      const hostHints = [query.get('host'), query.get('consoleHost'), query.get('coreHost')]
        .map(v => String(v ?? '')).filter(Boolean)
      const enterprise = hostHints.some(h => /enterprise\.trae\.cn/i.test(h))
      const apiOriginHint = [query.get('host'), query.get('coreHost')].find(h => /^https?:\/\//i.test(h))
      const origins = selectOrigins(SITE_ID, { enterprise, apiOrigin: apiOriginHint ?? info.Host ?? undefined, region: 'CN' })
      let credential = {
        providerId: SITE_ID,
        accessToken,
        refreshToken,
        expiresAt: when(jwt.TokenExpireAt ?? jwt.tokenExpireAt) || jwtExpiry(accessToken) || Date.now() + 24 * 3600 * 1000,
        userId: String(info.UserID ?? info.userId ?? query.get('userId') ?? ''),
        nickname: String(info.ScreenName ?? info.screenName ?? info.Name ?? info.name ?? ''),
        clientId: jwt.ClientID ?? query.get('clientId') ?? SITE.client,
        region: 'CN',
        enterprise: origins.enterprise === true,
        apiOrigin: origins.api,
        authOrigin: origins.auth,
        ...attempt.device,
        source: 'browser',
        updatedAt: Date.now(),
      }
      // Bind the JWT to this device through Trae CN's own renewal exchange.
      try {
        credential = await renew(credential)
      } catch (error) {
        log('[trae-cn] 设备绑定续期未成功，沿用回调令牌：' + safeMessage(error))
      }
      if (credential.userId === '') credential.userId = String(jwt.UserID ?? jwt.userId ?? 'trae-user')
      save(credential)
      lastError = undefined
      log('[trae-cn] 登录完成：' + (credential.nickname || credential.userId))
      await refreshCatalog({ force: true })
      onChange()
      attempt.result = { status: 'complete' }
    } catch (error) {
      attempt.result = { status: 'error', error: safeMessage(error) }
      log('[trae-cn] 登录失败：' + safeMessage(error))
    }
  }

  /**
   * Start a browser authorization attempt.
   *
   * `loginOptions.authorizeHost` selects the authorization entry for this
   * attempt only (personal `www.trae.cn` vs the enterprise console); the
   * `TRAE_AUTHORIZE_HOST` env var still wins so local debugging stays possible.
   */
  const beginLogin = async (loginOptions = {}) => {
    if (loginAttempt !== undefined) closeLoginAttempt(loginAttempt, true)
    const device = newDevice()
    // Trae CN's authorization page validates the callback against
    // ^http://127.0.0.1:(\d+)/authorize$ for the IDE/solo login flow, so the
    // callback URL must be exactly this path (no nonce suffix). Each attempt
    // owns its own loopback listener/port, which keeps it unambiguous.
    const callbackPath = '/authorize'
    const traceId = randomUUID()
    const attempt = { state: randomBytes(16).toString('hex'), device, done: false, result: { status: 'pending' }, timer: undefined }
    const cbServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const html = (ok, title, text) => {
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(callbackPage(ok, title, text))
      }
      if (url.pathname !== callbackPath) { res.writeHead(404).end(); return }
      if (attempt.done) { html(false, '本次登录已结束', '请回到 VS Code 重新发起登录。'); return }
      const query = url.searchParams
      if (query.get('error')) {
        attempt.done = true
        attempt.result = { status: 'error', error: query.get('error_description') || query.get('error') }
        html(false, '授权未完成', attempt.result.error)
        return
      }
      if (!query.get('userJwt') && !query.get('refreshToken')) {
        html(false, '授权回调缺少令牌', '请重新发起登录。')
        return
      }
      if (attempt.processing === true) { html(true, '正在完成登录', '请稍候…'); return }
      attempt.processing = true
      html(true, '授权已收到', '可以关闭此页面，回到 VS Code 查看登录状态。')
      void finalizeLogin(attempt, query).finally(() => { attempt.processing = false })
    })
    await new Promise((resolve, reject) => {
      cbServer.once('error', reject)
      cbServer.listen(0, '127.0.0.1', () => { cbServer.off('error', reject); resolve() })
    })
    attempt.server = cbServer
    const port = cbServer.address().port
    const callbackUrl = 'http://127.0.0.1:' + port + callbackPath
    const params = new URLSearchParams({
      login_version: '1',
      // Enterprise console blocks the legacy solo/TraeWork source for tenants whose
      // product type is TraeWork ("TraeWork 已升级为全新的 TRAE"). Identify as the
      // TRAE IDE client instead; the console accepts the same local callback flow.
      auth_from: 'trae',
      login_channel: 'native_ide',
      plugin_version: SITE.plugin,
      auth_type: 'local',
      client_id: SITE.client,
      redirect: '0',
      login_trace_id: traceId,
      auth_callback_url: callbackUrl,
      machine_id: device.machineId,
      device_id: device.deviceId,
      x_device_id: device.deviceId,
      x_machine_id: device.machineId,
      x_device_type: 'windows',
      x_app_version: SITE.ide,
      x_app_type: 'stable',
      hide_saas_login: 'false',
    })
    // Enterprise entry: www.trae.cn/authorization is the consumer/personal lane and
    // greys out enterprise tenant accounts in TRAE. Route browser sign-in through
    // the enterprise console; it accepts the same IDE callback params and returns
    // the enterprise host in the callback (`host`).
    const authBase = (process.env.TRAE_AUTHORIZE_HOST || loginOptions.authorizeHost || options.authorizeHost || SITE.console).replace(/\/+$/, '')
    attempt.authUrl = authBase + '/authorization?' + params.toString()
    attempt.timer = setTimeout(() => {
      if (attempt.result.status === 'pending') {
        attempt.result = { status: 'error', error: '登录超时（10 分钟），请重新发起' }
        attempt.done = true
      }
      closeLoginAttempt(attempt)
    }, LOGIN_TIMEOUT_MS)
    attempt.timer.unref?.()
    loginAttempt = attempt
    return { authUrl: attempt.authUrl, state: attempt.state }
  }

  const pollLogin = state => {
    if (loginAttempt !== undefined && loginAttempt.state === state) {
      const result = loginAttempt.result
      if (result.status === 'complete') { closeLoginAttempt(loginAttempt); return { status: 'complete' } }
      if (result.status === 'error') {
        const error = result.error
        closeLoginAttempt(loginAttempt)
        finishedLogins.delete(state)
        return { status: 'error', error }
      }
      return { status: 'pending' }
    }
    const finished = finishedLogins.get(state)
    if (finished !== undefined && finished.status === 'error') {
      finishedLogins.delete(state)
      return { status: 'error', error: finished.error }
    }
    return { status: 'pending' }
  }

  const cancelLogin = state => {
    if (loginAttempt !== undefined && (state === '' || loginAttempt.state === state)) closeLoginAttempt(loginAttempt)
  }

  // ---- public status ------------------------------------------------------
  const stateKeys = { loginKey: randomBytes(24).toString('hex'), modelsKey: randomBytes(24).toString('hex') }
  const status = () => {
    const credential = read()
    const signedIn = credential !== undefined
    return {
      providerId: TRAECN_PROVIDER_ID,
      displayName: 'Trae CN',
      chipText: '国内版',
      installed: true,
      auth: signedIn
        ? { state: 'signed-in', ...(credential.nickname ? { nickname: credential.nickname } : {}), expiresAtMs: credential.expiresAt || jwtExpiry(credential.accessToken), enterprise: credential.enterprise === true || credential.enterprise === 'true' }
        : { state: 'signed-out' },
      ...(lastError ? { error: lastError } : {}),
      catalog: {
        source: catalogSource,
        fetchedAt: catalogFetchedAt || undefined,
        error: catalogError,
        models: models.map(row => ({
          id: row.id,
          name: row.name,
          contextWindow: row.contextWindow,
          maxTokens: row.maxTokens,
          supportsImages: row.supportsImages === true,
          enabled: !disabled.has(row.id),
          ...(row.reasoning?.supportedEfforts ? { efforts: row.reasoning.supportedEfforts } : {}),
        })),
      },
      catalogSource,
      catalogFetchedAt: catalogFetchedAt || undefined,
      catalogError,
      loginKey: stateKeys.loginKey,
      modelsKey: stateKeys.modelsKey,
    }
  }

  const setModelEnabled = (id, enabled) => {
    if (!models.some(row => row.id === id)) return false
    const next = new Set(disabled)
    if (enabled) next.delete(id)
    else next.add(id)
    const unchanged = next.size === disabled.size && [...next].every(item => disabled.has(item))
    disabled = next
    saveSettings()
    if (!unchanged) { onChange() }
    return true
  }

  /** Select (enable) every model in the current Trae CN catalog, or none. */
  const setAllModelsEnabled = enabled => {
    const next = enabled === true ? new Set() : new Set(models.map(row => row.id))
    const unchanged = next.size === disabled.size && [...next].every(item => disabled.has(item))
    disabled = next
    saveSettings()
    if (!unchanged) { onChange() }
    return true
  }

  const logout = () => {
    clear()
    catalogSource = 'none'
    catalogFetchedAt = 0
    catalogError = undefined
    lastError = undefined
    models = []
    onChange()
  }

  // ---- lifecycle ----------------------------------------------------------
  const ready = (async () => {
    try {
      await listen()
      return true
    } catch (error) {
      lastError = 'Trae CN 本地桥启动失败：' + safeMessage(error)
      log('[trae-cn] ' + lastError)
      return false
    }
  })()

  const lane = {
    id: TRAECN_PROVIDER_ID,
    providerId: TRAECN_PROVIDER_ID,
    displayName: 'Trae CN',
    catalog,
    status,
    readCredential: read,
    beginLogin,
    pollLogin,
    cancelLogin,
    logout,
    refreshCatalog,
    setModelEnabled,
    setAllModelsEnabled,
    enabledModels,
    shim: { baseUrl: () => 'http://127.0.0.1:' + port, token: () => secret, ready },
    restart: async () => {
      await listen()
      await refreshCatalog({ force: true })
      onChange()
      return true
    },
    close: async () => {
      closed = true
      if (loginAttempt !== undefined) closeLoginAttempt(loginAttempt)
      if (server !== undefined) {
        await new Promise(resolve => server.close(() => resolve()))
        server.closeAllConnections?.()
        server = undefined
      }
    },
  }

  return lane
}
