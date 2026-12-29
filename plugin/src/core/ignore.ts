// Which paths are never synced. vaultctl's import has the same rules
// (crates/vaultctl/src/main.rs, fn skip).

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

/** Letters that some disks leave out of a name. */
const INVISIBLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

function isGitName(part: string): boolean {
  const seen = part.replace(INVISIBLE, "");
  return /^(\.git|git~1)$/i.test(seen.split(":")[0].replace(/[ .]+$/, ""));
}

/**
 * Nothing hidden is synced, so no settings, themes or plugins either: with
 * those, whoever has one device's token could run code on the others. The
 * rules hold for what a device sends and for what it takes from the server.
 */
export function makeIgnore(extra: string[] = []): (path: string) => boolean {
  const extraRes = extra.map((p) => p.trim()).filter((p) => p && !p.startsWith("#")).map(globToRegExp);
  return (path: string): boolean => {
    const parts = path.replace(INVISIBLE, "").split("/");
    if (parts.some((p) => p.startsWith("."))) return true;
    const name = parts[parts.length - 1];
    return name === "Thumbs.db" || name.endsWith(".icloud") || extraRes.some((re) => re.test(path));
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
