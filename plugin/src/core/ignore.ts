// Which paths are never synced. The same defaults are in vaultctl's import
// (crates/vaultctl/src/main.rs, fn skip).

export const PLUGIN_ID = "vaultsync";

export function makeIgnore(configDir: string, extra: string[] = []): (path: string) => boolean {
  const cfg = configDir.replace(/\/+$/, "");
  const perDevice = new Set([
    `${cfg}/workspace.json`,
    `${cfg}/workspace-mobile.json`,
    `${cfg}/workspaces.json`,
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
    if (perDevice.has(path)) return true;
    if (path.startsWith(`${cfg}/cache/`) || path === `${cfg}/cache`) return true;
    // This plugin's own folder holds the device token and sync state.
    if (path.startsWith(`${cfg}/plugins/${PLUGIN_ID}/`)) return true;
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
