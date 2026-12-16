/**
 * Direct WorkBuddy lane: no DSH, no DSH local gateway.
 *
 * The VS Code extension hosts the two WorkBuddy variants' loopback shims in
 * its own extension host process. Each variant owns:
 *
 *   - a credential store (its own login, written under the extension's data dir)
 *   - a live model catalog (fetched from the upstream)
 *   - a loopback OpenAI-compatible shim (the same wire-format handling the
 *     model dock plugin uses; vendored under src/vendor/workbuddy)
 *
 * The VS Code LanguageModelChatProvider then speaks to the shim exactly as it
 * used to speak to the DSH local gateway.
 *
 * The vendored modules come from `dsh-model-dock` (MIT). Only the pure-Node
 * pieces are vendored; nothing here imports the DSH host.
 */
import { WORKBUDDY_VARIANTS } from './vendor/workbuddy/variants.js';
import {
  WorkBuddyCredentialStore,
  WorkBuddyLoginClient,
  WORKBUDDY_AUTH_FILENAME,
  WORKBUDDY_AI_AUTH_FILENAME,
} from './vendor/workbuddy/auth.js';
import { WorkBuddyCatalog, fallbackFor } from './vendor/workbuddy/catalog.js';
import { createWorkBuddyShim } from './vendor/workbuddy/shim.js';
import {
  WorkBuddyUpstreamClient,
  prepareChatBody,
  prepareInternationalChatBody,
} from './vendor/workbuddy/upstream.js';
import { setWorkbuddyDataDir, workbuddyStateDir } from './vendor/workbuddy/paths.js';
import { readJsonFile } from './vendor/workbuddy/auth.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type WorkbuddyLaneId = 'safe_workbuddy' | 'safe_workbuddy-global';

/** A catalog row as the VS Code provider wants to see it. */
export type WorkbuddyCatalogModel = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  defaultContextWindow?: number;
  supportedContextWindows?: number[];
  supportsImages?: boolean;
  reasoning?: {
    supports?: boolean;
    onlyReasoning?: boolean;
    supportedEfforts?: string[];
    defaultEffort?: string;
    canDisableThinking?: boolean;
  };
  billing?: { free?: boolean; credits?: string; rateUnknown?: boolean };
};

export type WorkbuddyLane = {
  id: WorkbuddyLaneId;
  displayName: string;
  appName: string;
  region: 'cn' | 'global';
  signInUrl: string;
  store: InstanceType<typeof WorkBuddyCredentialStore>;
  catalog: InstanceType<typeof WorkBuddyCatalog>;
  client: InstanceType<typeof WorkBuddyUpstreamClient>;
  loginClient: InstanceType<typeof WorkBuddyLoginClient>;
  shim: ReturnType<typeof createWorkBuddyShim>;
  /** Fetch the upstream catalog into this lane's catalog. */
  refreshCatalog: () => Promise<boolean>;
  /** Load a previously saved catalog (if any) into this lane's catalog. */
  seedFromSavedCatalog: () => void;
  /** Persist the fetched catalog to disk so a restart can reuse it. */
  saveCatalog: (models: unknown[]) => void;
  /** Forget the stored credential (sign out). */
  logout: () => Promise<void>;
};

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read/write the saved-catalog file for one variant under our state dir. */
function catalogPathFor(variant: (typeof WORKBUDDY_VARIANTS)[number]): string {
  return `${workbuddyStateDir()}/${variant.catalogFilename}`;
}

/**
 * Create the two WorkBuddy lanes in-process.
 *
 * @param dataDir The extension's own data dir (its global storage). Nothing
 *   here reads or writes DSH's `.dsh-model-dock` directory.
 * @param log Optional log sink (VS Code output channel).
 */
export function createWorkbuddyLanes(
  dataDir: string,
  log: (line: string) => void = () => {},
): WorkbuddyLane[] {
  // Every vendored path helper resolves through workbuddyPluginDataDir();
  // point it at the extension's own storage, not a DSH profile.
  setWorkbuddyDataDir(dataDir);

  const lanes: WorkbuddyLane[] = [];
  for (const variant of WORKBUDDY_VARIANTS) {
    const catalog = new WorkBuddyCatalog({ region: variant.region, initial: fallbackFor(variant.region) });
    const client = new WorkBuddyUpstreamClient();
    const store = new WorkBuddyCredentialStore({
      variant,
      ownPath: `${dataDir}/${variant.authFilename}`,
      refresh: credential => client.refreshToken(credential),
    });

    // A variant with no credential shows no models at all (an empty group is
    // how the VS Code picker hides a provider without touching registration).
    void store.status().then(s => catalog.setVisible(s.state === 'signed-in'));

    const shim = createWorkBuddyShim({
      store,
      client,
      catalog,
      logger: { warn: (...a: unknown[]) => log(`[warn] ${a.map(String).join(' ')}`), error: (...a: unknown[]) => log(`[error] ${a.map(String).join(' ')}`) },
      prepareBody: (raw: string, options?: { defaultEffort?: string; modelId?: string }) => (variant.region === 'global' ? prepareInternationalChatBody(raw, options) : prepareChatBody(raw, options)),
      defaultEffortFor: (id: string) => catalog.current().find(m => m.id === id)?.reasoning?.defaultEffort,
    });

    const lane: WorkbuddyLane = {
      id: variant.id as WorkbuddyLaneId,
      displayName: variant.displayName,
      appName: variant.appName,
      region: variant.region as 'cn' | 'global',
      signInUrl: variant.signInUrl,
      store,
      catalog,
      client,
      loginClient: new WorkBuddyLoginClient(),
      shim,
      async refreshCatalog() {
        try {
          const credential = await store.resolve();
          const models = await client.fetchModels(credential);
          catalog.set(models, 'live', Date.now());
          lane.saveCatalog(models);
          catalog.setVisible(true);
          return true;
        } catch (error) {
          catalog.lastError = safeMessage(error);
          log(`[${variant.displayName}] 目录刷新失败：${safeMessage(error)}`);
          return false;
        }
      },
      seedFromSavedCatalog() {
        const saved = readJsonFile(catalogPathFor(variant)) as { models?: unknown[]; fetchedAtMs?: number } | undefined;
        if (!saved || !Array.isArray(saved.models) || saved.models.length === 0) return;
        catalog.set(saved.models as WorkbuddyCatalogModel[], 'saved', saved.fetchedAtMs);
      },
      saveCatalog(models: unknown[]) {
        try {
          const path = catalogPathFor(variant);
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          writeFileSync(path, JSON.stringify({ version: 1, fetchedAtMs: Date.now(), models }, null, 2) + '\n', { mode: 0o600 });
        } catch (error) {
          log(`[${variant.displayName}] 保存目录失败：${safeMessage(error)}`);
        }
      },
      async logout() {
        await store.logout();
        catalog.setVisible(false);
      },
    };
    lanes.push(lane);
  }
  return lanes;
}

export { WORKBUDDY_AUTH_FILENAME, WORKBUDDY_AI_AUTH_FILENAME };

/**
 * Short platform prefix shown in front of a model's display name so the model
 * picker (which only renders `name`) tells which lane a model came from.
 * Add one entry per future platform; keep them short and unambiguous.
 */
export const LANE_SHORT_LABELS: Readonly<Record<string, string>> = {
  safe_workbuddy: 'WB',
  'safe_workbuddy-global': 'WBAI',
};

/**
 * `Deepseek-V4.1-Flash · x0.03`: the model name shown in the VS Code picker.
 *
 * The consumption multiplier (`billing.credits`, e.g. `x0.03` / `x6.67`) is
 * appended so the picker tells cheap models from expensive ones at a glance;
 * a zero multiplier reads `free`. The lane tag (`WB` / `WBAI`) is deliberately
 * NOT in the display name — the picker row is tight on horizontal space, so it
 * lives in `tooltip` instead (see `toRegisteredWorkbuddyModel`).
 */
export function laneDisplayName(modelName: string, free = false, rate?: string): string {
  if (free) return `${modelName} · free`;
  return rate ? `${modelName} · ${rate}` : modelName;
}

/**
 * One entry per reasoning effort spelling the WorkBuddy upstreams accept.
 */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/**
 * The effort ladder a singular declaration implies.
 * Mirrors `SINGULAR_EFFORT_LADDER` in vendored upstream.js: a row that carries
 * a single nominal `defaultEffort` honours the whole ladder, so the picker
 * stays available instead of collapsing to one option.
 */
const SINGULAR_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Build the VS Code model-picker "Effort Level" schema for a WorkBuddy row.
 *
 * VS Code renders the picker from `configurationSchema.properties.<key>` only
 * when `group === 'navigation'` and `enum` has at least two entries; the user's
 * choice arrives back as `options.modelConfiguration.reasoningEffort`. Rows
 * with a single effort (e.g. `hy4flash` only accepts `high`) or no reasoning
 * support (e.g. `auto`) get no control.
 */
export function buildReasoningEffortSchema(
  reasoning: WorkbuddyCatalogModel['reasoning'],
): import('./gateway.js').ModelConfigurationSchema | undefined {
  if (!reasoning || reasoning.supports !== true) return undefined;
  const declared = Array.isArray(reasoning.supportedEfforts)
    ? [...new Set(reasoning.supportedEfforts.filter((v): v is string => typeof v === 'string' && v in EFFORT_LABELS))]
    : [];
  const efforts = declared.length === 0
    && typeof reasoning.defaultEffort === 'string'
    && reasoning.defaultEffort in EFFORT_LABELS
      ? [...SINGULAR_EFFORT_LADDER]
      : declared;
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
        enumItemLabels: efforts.map(e => EFFORT_LABELS[e] ?? e),
        ...(defaultEffort === undefined ? {} : { default: defaultEffort }),
      },
    },
  };
}

/**
 * Convert one WorkBuddy catalog row into the model descriptor the VS Code
 * provider and the OpenAI request builder both speak (DockModel + VsModel).
 *
 * Ids are namespaced exactly like the DSH gateway used to do:
 *   safe_workbuddy-global/deepseek-v4.1-flash
 * so a model the user already picked in Copilot Chat keeps resolving.
 */
export function toRegisteredWorkbuddyModel(
  lane: WorkbuddyLane,
  row: WorkbuddyCatalogModel,
): { info: import('./gateway.js').VsModel; dock: import('./gateway.js').DockModel } | null {
  if (typeof row?.id !== 'string' || row.id === '') return null;
  const contextWindow = Number.isFinite(row.contextWindow) && row.contextWindow >= 4096
    ? Math.min(row.contextWindow, 4_000_000)
    : 128000;
  const maxOutputTokens = Math.max(1024, Math.min(32768, Math.floor(contextWindow / 4)));
  const maxInputTokens = Math.max(3072, contextWindow - maxOutputTokens);
  const free = row.billing?.free === true;
  const rate = typeof row.billing?.credits === 'string' && row.billing.credits ? row.billing.credits : undefined;
  const modelName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id;
  const displayName = laneDisplayName(modelName, free, rate);
  const capabilities = { imageInput: row.supportsImages !== false, toolCalling: true };
  const id = `${lane.id}/${row.id}`;
  const effortSchema = buildReasoningEffortSchema(row.reasoning);
  const dock: import('./gateway.js').DockModel = {
    id, provider: lane.id, name: modelName, free, ...(rate ? { rate } : {}),
    contextWindow, maxInputTokens, maxOutputTokens, capabilities,
  };
  const info: import('./gateway.js').VsModel = {
    id,
    name: displayName,
    family: lane.id,
    version: '1',
    detail: `${lane.displayName} · ${free ? '免费' : rate ? `倍率 ${rate}` : '未标注价格'}`,
    tooltip: `${LANE_SHORT_LABELS[lane.id] ?? lane.id} · ${lane.displayName}\n${displayName}\n${lane.displayName} · ${free ? '免费' : rate ? `倍率 ${rate}` : '未标注价格'}\n上下文 ${Math.round(contextWindow / 1000)}K token。由 WorkBuddy 直连（本扩展内）提供。`,
    maxInputTokens,
    maxOutputTokens,
    capabilities: { imageInput: capabilities.imageInput, toolCalling: capabilities.toolCalling },
    ...(effortSchema === undefined ? {} : { configurationSchema: effortSchema }),
  };
  return { info, dock };
}
