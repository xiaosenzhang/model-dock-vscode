/**
 * Direct 千问办公（QwenWork）lane: extension-host, no DSH.
 *
 * Two halves:
 *   1. Device-authorization login (PKCE + poll) — the flow the QwenWork desktop
 *      app itself uses. The extension does its own login, no desktop app needed.
 *   2. The lane's loopback chat shim + live catalog, vendored from the
 *      dsh-model-dock qwenwork-direct lane (MIT) under src/vendor/qwenwork.
 *
 * Credential document lives in our own data dir (`<globalStorage>/qwenwork/`).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer } from 'node:http';
import { createChatShimHandler } from './vendor/qwenwork/lib/chat-shim.js';
import { fetchChatModesCatalog } from './vendor/qwenwork/lib/catalog.js';
import { FALLBACK_QWENWORK_MODELS, formatRate, resolveDisplayIds } from './vendor/qwenwork/lib/models.js';
import { requestTokenRefresh } from './vendor/qwenwork/lib/auth.js';
import { readJsonFile, writeJsonAtomic } from './vendor/workbuddy/auth.js';

export type QwenworkLaneId = 'safe_qwenwork';

/** The gateway host the QwenWork CN desktop app's device flow uses. */
const QWENWORK_ORIGIN = 'https://gateway.qwenwork.cn';
/** The desktop app's OAuth client id (QWENWORK_CN_CLIENT_ID). */
const QWENWORK_CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb';
const QWENWORK_REDIRECT_URI = 'qwenwork-cn://';
/** Account context (user / plan / quota) the app reads after login. */
const ACCOUNT_CONTEXT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing';

export type QwenworkModel = {
  id: string;
  displayNameId?: string;
  shortName?: string;
  billingRate?: number;
  supportsImages?: boolean;
  isReasoning?: boolean;
  contextWindow: number;
  maxTokens: number;
  badges?: string[];
  isDefault?: boolean;
};

export type QwenworkCredential = {
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: { id?: string; name?: string; email?: string; username?: string; tier?: string; planName?: string; isBiz?: boolean; orgId?: string; orgType?: string };
  loginDeviceId?: string;
  loginMethod?: string;
};

export type QwenworkLane = {
  id: QwenworkLaneId;
  displayName: string;
  store: {
    read: () => QwenworkCredential | undefined;
    save: (credential: QwenworkCredential) => void;
    clear: () => void;
  };
  /** Whether a credential is stored. */
  isSignedIn: () => boolean;
  /** Start a device flow: returns the authUrl the human opens + a poll(). */
  startLogin: () => Promise<{ authUrl: string; poll: () => Promise<QwenworkCredential> }>;
  /** Fetch the live catalog into memory. */
  refreshCatalog: () => Promise<boolean>;
  catalog: () => QwenworkModel[];
  catalogState: { source: 'fallback' | 'live' | 'saved'; error?: string };
  /** Loopback OpenAI-compatible endpoint for chat completions. */
  shim: { baseUrl: () => string; token: () => string; ready: Promise<boolean>; close: () => Promise<void> };
};

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(64).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
}

/** One account-context lookup (best-effort) to fill the user identity. */
async function fetchUserInfo(token: string): Promise<QwenworkCredential['user']> {
  try {
    const res = await fetch(`${QWENWORK_ORIGIN}${ACCOUNT_CONTEXT_PATH}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-Request-Id': randomUUID() },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return undefined;
    const body = await res.json() as any;
    const data = body?.data?.user ?? body?.user ?? body?.data ?? {};
    if (typeof data?.id !== 'string') return undefined;
    return {
      id: data.id,
      name: data.name,
      email: data.email,
      username: data.username,
      tier: data.tier,
      planName: data.planName,
      isBiz: data.isBiz,
      orgId: data.orgId ?? undefined,
      orgType: data.orgType ?? undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Create the 千问办公 lane in-process.
 */
export function createQwenworkLane(dataDir: string, log: (line: string) => void = () => {}): QwenworkLane {
  const authPath = `${dataDir}/qwenwork-auth.json`;
  mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });

  const read = (): QwenworkCredential | undefined => {
    const doc = readJsonFile(authPath) as { token?: unknown } | undefined;
    if (!doc || typeof doc.token !== 'string' || doc.token === '') return undefined;
    return doc as unknown as QwenworkCredential;
  };
  const save = (credential: QwenworkCredential): void => {
    writeJsonAtomic(authPath, { version: 1, ...credential });
  };
  const clear = (): void => {
    rmSync(authPath, { force: true });
  };

  let models: QwenworkModel[] = [...FALLBACK_QWENWORK_MODELS] as QwenworkModel[];
  const catalogState: QwenworkLane['catalogState'] = { source: 'fallback' };

  /** Refresh the token when it is expired / about to expire. */
  const ensureFresh = async (c: QwenworkCredential): Promise<QwenworkCredential> => {
    const expiresAtMs = c.expiresAt ? Date.parse(c.expiresAt) : 0;
    const needsRefresh = !expiresAtMs || expiresAtMs <= Date.now() + 60_000;
    if (!needsRefresh || !c.refreshToken) return c;
    try {
      const refreshed = await requestTokenRefresh(c.refreshToken);
      const next: QwenworkCredential = {
        ...c,
        token: refreshed.token,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt.toISOString() } : {}),
      };
      save(next);
      return next;
    } catch (error) {
      log(`千问办公 token 续期失败：${error instanceof Error ? error.message : String(error)}`);
      return c;
    }
  };

  // Loopback shim (chat completions).
  const secret = randomBytes(32).toString('hex');
  const handle = createChatShimHandler({
    getCredential: async () => {
      const c = read();
      if (!c) throw new Error('千问办公未登录');
      return ensureFresh(c);
    },
    sharedSecret: secret,
    getModels: () => models,
    logger: {
      info: (...a: unknown[]) => log(`[qwen] ${a.map(String).join(' ')}`),
      warn: (...a: unknown[]) => log(`[qwen warn] ${a.map(String).join(' ')}`),
      error: (...a: unknown[]) => log(`[qwen error] ${a.map(String).join(' ')}`),
    },
  });

  let port = 0;
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  const ready = new Promise<boolean>((resolve) => {
    server.once('error', (e) => { log(`qwen shim error: ${String(e)}`); resolve(false); });
    server.listen(0, '127.0.0.1', () => { port = (server.address() as { port: number }).port; resolve(true); });
  });
  server.unref?.();

  const lane: QwenworkLane = {
    id: 'safe_qwenwork',
    displayName: '千问办公',
    store: { read, save, clear },
    isSignedIn: () => read() !== undefined,
    async startLogin() {
      const { verifier, challenge } = pkce();
      const nonce = randomUUID();
      const machineId = randomUUID();
      const params = new URLSearchParams({
        challenge,
        challenge_method: 'S256',
        nonce,
        machine_id: machineId,
        client_id: QWENWORK_CLIENT_ID,
        redirect_uri: QWENWORK_REDIRECT_URI,
      });
      const authUrl = `${QWENWORK_ORIGIN}/device/selectAccounts?${params.toString()}`;
      let finished = false;
      let tokenInfo: { token: string; refresh_token?: string; expires_at?: string; refresh_token_expires_at?: string } | undefined;
      const poll = async (): Promise<QwenworkCredential> => {
        if (tokenInfo) return finish(tokenInfo);
        const deadline = Date.now() + 5 * 60 * 1000;
        while (Date.now() < deadline && !finished) {
          const q = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
          let res;
          try {
            res = await fetch(`${QWENWORK_ORIGIN}/api/v1/deviceToken/poll?${q.toString()}`, {
              headers: { Accept: 'application/json', 'X-Request-Id': randomUUID() },
              signal: AbortSignal.timeout(20_000),
            });
          } catch (e) {
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          if (res.status === 404) { await new Promise(r => setTimeout(r, 1000)); continue; }
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`千问办公登录轮询失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
          }
          const data = await res.json() as any;
          if (typeof data?.token === 'string' && data.token) {
            if (data.nonce !== nonce) throw new Error('千问办公登录响应不匹配（nonce）');
            tokenInfo = {
              token: data.token,
              refresh_token: data.refresh_token,
              expires_at: data.expires_at ?? data.expiresAt,
              refresh_token_expires_at: data.refresh_token_expires_at ?? data.refreshTokenExpiresAt,
            };
            finished = true;
            return finish(tokenInfo);
          }
          await new Promise(r => setTimeout(r, 1000));
        }
        throw new Error('千问办公登录超时（5 分钟）');
      };
      const finish = async (info: { token: string; refresh_token?: string; expires_at?: string; refresh_token_expires_at?: string }): Promise<QwenworkCredential> => {
        const user = await fetchUserInfo(info.token);
        const credential: QwenworkCredential = {
          token: info.token,
          ...(info.refresh_token ? { refreshToken: info.refresh_token } : {}),
          ...(info.expires_at ? { expiresAt: new Date(info.expires_at).toISOString() } : {}),
          ...(user ? { user } : {}),
          loginDeviceId: machineId,
          loginMethod: 'browser',
        };
        save(credential);
        return credential;
      };
      return { authUrl, poll };
    },
    async refreshCatalog() {
      try {
        const c = read();
        if (!c) return false;
        const fresh = await ensureFresh(c);
        const { models: live } = await fetchChatModesCatalog({ token: fresh.token });
        models = live as QwenworkModel[];
        catalogState.source = 'live';
        catalogState.error = undefined;
        return true;
      } catch (e) {
        catalogState.error = e instanceof Error ? e.message : String(e);
        log(`千问办公目录刷新失败：${catalogState.error}`);
        return false;
      }
    },
    catalog: () => models,
    catalogState,
    shim: {
      baseUrl: () => `http://127.0.0.1:${port}`,
      token: () => secret,
      ready,
      close: () => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
    },
  };
  return lane;
}

/** Short lane tag shown in front of a model name (same convention as WB/WBAI). */
export const QWENWORK_SHORT_LABEL = 'QW';

/**
 * Convert one 千问办公 catalog row into the VS Code model metadata
 * (`VsModel` + the `DockModel` the OpenAI request builder needs).
 *
 * Ids are namespaced `safe_qwenwork/<public id>`; the public id is the row's
 * `displayNameId` (e.g. `qwen3.8-flash`) when present, else `id`.
 */
export function toRegisteredQwenworkModel(
  lane: QwenworkLane,
  row: QwenworkModel,
): { info: import('./gateway.js').VsModel; dock: import('./gateway.js').DockModel } | null {
  if (typeof row?.id !== 'string' || row.id === '') return null;
  const publicId = typeof row.displayNameId === 'string' && row.displayNameId ? row.displayNameId : row.id;
  if (publicId === '') return null;
  const contextWindow = Number.isFinite(row.contextWindow) && row.contextWindow >= 4096
    ? Math.min(row.contextWindow, 4_000_000)
    : 128000;
  const maxOutputTokens = Math.max(1024, Math.min(32768, Math.floor(contextWindow / 4)));
  const maxInputTokens = Math.max(3072, contextWindow - maxOutputTokens);
  const rate = typeof row.billingRate === 'number' ? row.billingRate : undefined;
  const rateText = rate !== undefined ? (formatRate(rate) || '未标注价格') : '未标注价格';
  const free = rate === 0;
  const modelName = row.shortName || publicId;
  const displayName = `${QWENWORK_SHORT_LABEL} · ${modelName}${free ? ' · 免费' : ''}`;
  const capabilities = { imageInput: row.supportsImages === true, toolCalling: true };
  const id = `${lane.id}/${publicId}`;
  const dock: import('./gateway.js').DockModel = {
    id, provider: lane.id, name: modelName, free, ...(rateText ? { rate: rateText } : {}),
    contextWindow, maxInputTokens, maxOutputTokens, capabilities,
  };
  const info: import('./gateway.js').VsModel = {
    id,
    name: displayName,
    family: lane.id,
    version: '1',
    detail: `${lane.displayName} · ${rateText}`,
    tooltip: `${displayName}\n${lane.displayName} · ${rateText}\n上下文 ${Math.round(contextWindow / 1000)}K token。由千问办公直连（本扩展内）提供。`,
    maxInputTokens,
    maxOutputTokens,
    capabilities: { imageInput: capabilities.imageInput, toolCalling: capabilities.toolCalling },
  };
  return { info, dock };
}

export { formatRate, resolveDisplayIds };
