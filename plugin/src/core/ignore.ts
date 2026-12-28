// Which paths are never synced. The same defaults are in vaultctl's import
// (crates/vaultctl/src/main.rs, fn skip).

export const PLUGIN_ID = "vaultsync";

/** Its settings hold a GitHub token, so they never leave the device. */
const BRAT_ID = "obsidian42-brat";

/** The one spelling of a path the server stores, which is also how Obsidian
 *  shows it. Mirrors `canonical` in crates/vaultd-core/src/paths.rs. */
export const canonical = (path: string) => path.normalize("NFC").replace(/[\u00a0\u202f]/g, " ");

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Why the server would refuse this path, or null if it is fine. Mirrors
 *  `validate` in crates/vaultd-core/src/paths.rs. */
export function invalidPath(path: string): string | null {
  if (/[\\\0\n\r]/.test(path)) return "its name has a backslash or line break";
  if (bytes(path) > 1024 || path.split("/").some((p) => bytes(p) > 255)) return "its name is too long";
  if (path.split("/").some(isGitName)) return "git keeps this name for itself; rename it";
  if (canonical(path) !== path) return "its name has special spaces or split accents; rename it";
  return null;
}

function isGitName(part: string): boolean {
  const seen = part.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "");
  return /^(\.git|git~1)$/i.test(seen.split(":")[0].replace(/[ .]+$/, ""));
}

export interface IgnoreOptions {
  /** Sync the settings folder at all. */
  configDir?: boolean;
  /** Sync other plugins' data.json. */
  pluginSettings?: boolean;
}

export function makeIgnore(configDir: string, extra: string[] = [], opts: IgnoreOptions = {}): (path: string) => boolean {
  const { configDir: syncConfig = true, pluginSettings = false } = opts;
  const cfg = configDir.replace(/\/+$/, "");
  const perDevice = new Set([
    `${cfg}/workspace.json`,
    `${cfg}/workspace-mobile.json`,
    `${cfg}/workspaces.json`,
    // Which plugins are on. Another device's list could turn this one off.
    `${cfg}/community-plugins.json`,
  ]);
  const extraRes = extra.map((p) => p.trim()).filter((p) => p && !p.startsWith("#")).map(globToRegExp);

  return (path: string): boolean => {
    const parts = path.split("/");
    const name = parts[parts.length - 1];
    if (name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".icloud")) return true;
    if (path === ".gitattributes") return true; // managed by the server
    // Hidden files and folders are not part of the vault, except the
    // settings folder.
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith(".") && !(i === 0 && parts[0] === cfg && parts.length > 1)) return true;
    }
    // (Must be ignored, not just unlisted: files that vanish from the listing
    // would be sent as deletes.)
    if (!syncConfig && path.startsWith(`${cfg}/`)) return true;
    if (perDevice.has(path)) return true;
    if (path.startsWith(`${cfg}/cache/`) || path === `${cfg}/cache`) return true;
    // This plugin's own folder holds the device token and sync state.
    if (path.startsWith(`${cfg}/plugins/${PLUGIN_ID}/`)) return true;
    // Other plugins keep their settings, often with tokens, in data.json.
    const own = path.startsWith(`${cfg}/plugins/`) ? parts.slice(cfg.split("/").length + 1) : [];
    if (own.length === 2 && own[1] === "data.json" && (!pluginSettings || own[0] === BRAT_ID)) return true;
    return extraRes.some((re) => re.test(path));
  };
}

/**
 * Small glob syntax for the "extra ignore" setting:
 * `*` matches within one folder, `**` across folders, a trailing `/` means a
 * whole folder, and a pattern without `/` matches a file name anywhere.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob;
  let folder = false;
  if (g.endsWith("/")) {
    folder = true;
    g = g.slice(0, -1);
  }
  const anywhere = !g.includes("/");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const prefix = anywhere ? "(^|.*/)" : "^";
  const suffix = folder ? "/.*$" : "(/.*)?$";
  return new RegExp(prefix + re + suffix);
}
