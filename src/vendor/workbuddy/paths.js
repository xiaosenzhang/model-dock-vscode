/**
 * The plugin's data directory — the ONE place every file the plugin owns lives.
 *
 * Layout: `<profile>/.dsh-model-dock/` with the credential at the root
 * and the rebuildable caches under `state/`. Everything the plugin writes —
 * credentials, saved catalogs, the App-version cache, the settings file — lands
 * here, so a profile directory never collects loose `.workbuddy-*` files and
 * "clear the caches" can never be mistaken for "clear the credential".
 *
 * The profile is discovered the way the credential store always did: by asking
 * the profiles tree which one *declares* this package in its manifest. A plugin
 * is installed into a profile by link, so walking up from this module's own
 * location would miss the profile for exactly the install shape a developer
 * uses (`file:` / `link:` dependencies).
 *
 * Fallbacks, in order: `DSH_MODEL_DOCK_DATA_DIR` env override → the discovered
 * profile → the Harness home (a checkout running its own tests, or a host
 * loading the plugin from outside any profile).
 *
 * @module dsh-model-dock/paths
 */
import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The per-profile directory the plugin's data folder lives under. */
export const WORKBUDDY_DATA_DIR_NAME = '.dsh-model-dock'

/** The directory inside the data dir where the rebuildable state files live. */
export const WORKBUDDY_STATE_DIR_NAME = 'state'

/** Environment override for the whole data directory. */
export const WORKBUDDY_DATA_DIR_ENV = 'DSH_MODEL_DOCK_DATA_DIR'

const PROFILES_DIR_NAME = 'profiles'

/** The npm name of this package, as a profile's manifest declares it. */
const PLUGIN_PACKAGE_NAME = 'dsh-model-dock'

/** The Harness home: `$DSH_HOME`, else `~/.dsh`. */
export function resolveDshHome() {
  const override = process.env.DSH_HOME
  if (override !== undefined && override.trim() !== '') return override
  return join(homedir(), '.dsh')
}

/**
 * Whether a profile directory declares this plugin.
 *
 * Read from the profile's manifest rather than inferred from this module's own
 * location, because DSH installs a plugin into a profile by *link*: the manifest
 * carries `"dsh-model-dock": "file:…"` or `"link:/path"`, while Node
 * resolves the module to that real path, which can lie outside `$DSH_HOME`.
 */
function profileDeclaresPlugin(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    return typeof manifest.dependencies?.[PLUGIN_PACKAGE_NAME] === 'string'
      || typeof manifest.devDependencies?.[PLUGIN_PACKAGE_NAME] === 'string'
  } catch {
    return false
  }
}

/**
 * The profile directory this plugin belongs to, or undefined when none can be
 * determined.
 *
 * [VS Code extension fork] The package-location link test (which needed
 * import.meta.url) is dropped: the extension always calls setWorkbuddyDataDir
 * at activation and never relies on DSH profile discovery. Only the manifest
 * declaration is kept as a harmless fallback.
 */
export function discoverProfileDir() {
  const profilesRoot = join(resolveDshHome(), PROFILES_DIR_NAME)
  let entries
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = join(profilesRoot, entry.name)
    if (profileDeclaresPlugin(dir)) candidates.push(dir)
  }
  if (candidates.length === 0) return undefined
  return candidates[0]
}

/**
 * The plugin's data directory: `<profile>/.dsh-model-dock`.
 *
 * Falls back to the Harness home when no profile can be discovered, so the
 * plugin always has somewhere to write; `DSH_MODEL_DOCK_DATA_DIR` overrides
 * either way.
 *
 * [VS Code extension fork] The extension host has no DSH profile: it calls
 * setWorkbuddyDataDir() once at activation with its own extension-storage
 * path, which takes precedence over the DSH discovery below.
 */
let extensionDataDir

export function setWorkbuddyDataDir(dir) {
  extensionDataDir = dir
}

export function workbuddyPluginDataDir() {
  if (extensionDataDir !== undefined && extensionDataDir !== '') return extensionDataDir
  const override = process.env[WORKBUDDY_DATA_DIR_ENV]
  if (override !== undefined && override.trim() !== '') return override
  const base = discoverProfileDir() ?? resolveDshHome()
  return join(base, WORKBUDDY_DATA_DIR_NAME)
}

/**
 * The directory the rebuildable state files live in:
 * `<data dir>/state/` (saved catalogs, App-version cache).
 */
export function workbuddyStateDir() {
  return join(workbuddyPluginDataDir(), WORKBUDDY_STATE_DIR_NAME)
}
