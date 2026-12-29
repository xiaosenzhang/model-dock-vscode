/**
 * Trae CN (trae.cn) direct lane for the VS Code extension.
 *
 * The protocol implementation is adapted from the MIT-licensed
 * dsh-model-dock/traecn-direct lane (Xinling 安全模型坞) and keeps its own
 * credential/catalog storage under the extension's global storage directory.
 * No DSH host or desktop Trae client is required.
 */
import {
  createTraeCnLane as createTraeCnLaneJs,
  TRAE_CN_AUTHORIZE_HOSTS,
} from './vendor/traecn/lane.js';
import type { DockModel, ModelConfigurationSchema, VsModel } from './gateway.js';

export type TraeCnLaneId = 'safe_trae-cn';

export type TraeCnReasoning = {
  supports?: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string;
  wireMap?: Record<string, string>;
};

export type TraeCnCatalogModel = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  supportsImages?: boolean;
  inputModalities?: string[];
  billing?: { free?: boolean; credits?: string };
  reasoning?: TraeCnReasoning;
};

export type TraeCnStatus = {
  providerId: string;
  displayName: string;
  auth?: { state?: string; nickname?: string; expiresAtMs?: number; enterprise?: boolean };
  error?: string;
  catalogSource?: string;
  catalogFetchedAt?: number;
  catalogError?: string;
};

export type TraeCnLoginPoll = {
  status: 'pending' | 'complete' | 'error';
  error?: string;
};

/** Trae CN account kind selected at sign-in time. */
export type TraeCnAccountKind = 'personal' | 'enterprise';

/**
 * Authorization entry point for a Trae CN account kind. Personal accounts sign
 * in through the consumer page; enterprise accounts through the console.
 */
export function traeCnAuthorizeHost(kind: TraeCnAccountKind): string {
  return TRAE_CN_AUTHORIZE_HOSTS[kind];
}

export type TraeCnLane = {
  id: TraeCnLaneId;
  displayName: string;
  isSignedIn: () => boolean;
  catalog: () => TraeCnCatalogModel[];
  status: () => TraeCnStatus;
  beginLogin: (kind: TraeCnAccountKind) => Promise<{ authUrl: string; state: string }>;
  pollLogin: (state: string) => TraeCnLoginPoll;
  cancelLogin: (state?: string) => void;
  logout: () => void;
  refreshCatalog: (opts?: { force?: boolean }) => Promise<boolean>;
  shim: { baseUrl: () => string; token: () => string; ready: Promise<boolean> };
  close: () => Promise<void>;
};

/**
 * Create the in-process Trae CN lane. Its loopback OpenAI-compatible shim is
 * bound to a random local port and bearer token, exactly like the other lanes.
 */
export function createTraeCnLane(dataDir: string, log: (line: string) => void = () => {}): TraeCnLane {
  const raw = createTraeCnLaneJs({ dataDir, stateDir: dataDir, log });
  const lane: TraeCnLane = {
    id: 'safe_trae-cn',
    displayName: 'Trae CN',
    isSignedIn: () => raw.readCredential() !== undefined,
    catalog: () => raw.catalog.current() as TraeCnCatalogModel[],
    status: () => raw.status() as TraeCnStatus,
    beginLogin: async (kind: TraeCnAccountKind) => raw.beginLogin({ authorizeHost: traeCnAuthorizeHost(kind) }) as Promise<{ authUrl: string; state: string }>,
    pollLogin: (state: string) => raw.pollLogin(state) as TraeCnLoginPoll,
    cancelLogin: (state?: string) => { raw.cancelLogin(state); },
    logout: () => { raw.logout(); },
    refreshCatalog: async (opts?: { force?: boolean }) => {
      try {
        await raw.refreshCatalog(opts ?? {});
        return raw.status().catalogError === undefined;
      } catch (error) {
        log(`[trae-cn] 目录刷新失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    shim: raw.shim as TraeCnLane['shim'],
    close: async () => { await raw.close(); },
  };
  return lane;
}

/** Short lane tag shown in the tooltip. */
export const TRAECN_SHORT_LABEL = 'TRAE';

const TRAECN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/**
 * Build the VS Code "Effort Level" schema from Trae's
 * reasoning_effort_config. Trae's wire spellings are mapped by the lane's
 * shim; this schema exposes the normalized levels VS Code can offer.
 */
export function buildTraeCnEffortSchema(reasoning?: TraeCnReasoning): ModelConfigurationSchema | undefined {
  if (!reasoning || reasoning.supports !== true) return undefined;
  const declared = Array.isArray(reasoning.supportedEfforts)
    ? reasoning.supportedEfforts.filter((v): v is string => typeof v === 'string' && v in TRAECN_EFFORT_LABELS)
    : [];
  const efforts = [...new Set(declared)];
  if (efforts.length < 2) return undefined;
  const defaultEffort = typeof reasoning.defaultEffort === 'string' && efforts.includes(reasoning.defaultEffort)
    ? reasoning.defaultEffort
    : undefined;
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        group: 'navigation',
        enum: efforts,
        enumItemLabels: efforts.map(e => TRAECN_EFFORT_LABELS[e] ?? e),
        ...(defaultEffort === undefined ? {} : { default: defaultEffort }),
      },
    },
  };
}

/**
 * Convert one Trae CN catalog row into the VS Code model descriptor
 * (DockModel + VsModel). The upstream model id is kept separately by the
 * extension so the loopback shim receives the raw config_name.
 */
export function toRegisteredTraeCnModel(
  lane: Pick<TraeCnLane, 'id' | 'displayName'>,
  row: TraeCnCatalogModel,
): { info: VsModel; dock: DockModel } | null {
  if (typeof row?.id !== 'string' || row.id === '') return null;
  const contextWindow = Number.isFinite(row.contextWindow) && row.contextWindow >= 4096
    ? Math.min(row.contextWindow, 4_000_000)
    : 128000;
  const maxOutputTokens = Math.max(1024, Math.min(32768, Math.floor(contextWindow / 4)));
  const maxInputTokens = Math.max(3072, contextWindow - maxOutputTokens);
  const free = row.billing?.free === true;
  const rate = typeof row.billing?.credits === 'string' && row.billing.credits ? row.billing.credits : undefined;
  const modelName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id;
  const displayName = free ? `${modelName} · free` : rate ? `${modelName} · ${rate}` : modelName;
  const capabilities = { imageInput: row.supportsImages === true, toolCalling: true };
  const id = `${lane.id}/${row.id}`;
  const effortSchema = buildTraeCnEffortSchema(row.reasoning);
  const detail = `${lane.displayName} · ${free ? '免费' : rate ? `倍率 ${rate}` : '未标注价格'}`;
  const dock: DockModel = {
    id,
    provider: lane.id,
    name: modelName,
    free,
    ...(rate ? { rate } : {}),
    contextWindow,
    maxInputTokens,
    maxOutputTokens,
    capabilities,
  };
  const info: VsModel = {
    id,
    name: displayName,
    family: lane.id,
    version: '1',
    detail,
    tooltip: `${TRAECN_SHORT_LABEL} · ${lane.displayName}\n${displayName}\n${detail}\n上下文 ${Math.round(contextWindow / 1000)}K token。由 Trae CN 直连（本扩展内）提供。`,
    maxInputTokens,
    maxOutputTokens,
    capabilities: { imageInput: capabilities.imageInput, toolCalling: capabilities.toolCalling },
    ...(effortSchema === undefined ? {} : { configurationSchema: effortSchema }),
  };
  return { info, dock };
}
