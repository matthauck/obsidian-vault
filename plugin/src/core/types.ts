// Interfaces the sync engine needs from its surroundings. The Obsidian
// plugin implements them with the vault API; tests implement them in memory.

import type { ChangesResponse, Hello, PushChange, PushRequest, PushResponse } from "./protocol";

export interface FileStat {
  path: string;
  size: number;
  mtime: number;
}

/** The vault's files, by `/`-separated path relative to the vault root. */
export interface VaultFs {
  /** Every file that might be synced (the engine applies the ignore rules). */
  list(): Promise<FileStat[]>;
  read(path: string): Promise<ArrayBuffer>;
  /** Creates parent folders as needed. Returns the file's new stat. */
  write(path: string, data: ArrayBuffer): Promise<FileStat>;
  /** Removes a file (the plugin moves it to the vault's .trash). */
  remove(path: string): Promise<void>;
  stat(path: string): Promise<FileStat | null>;
}

export interface Transport {
  hello(): Promise<Hello>;
  changes(since: string | null): Promise<ChangesResponse>;
  /** `size`, when known, sets how long the download may take. */
  downloadBlob(oid: string, size?: number): Promise<ArrayBuffer>;
  downloadLfs(oid: string, size?: number): Promise<ArrayBuffer>;
  missing(sha256: string[]): Promise<string[]>;
  upload(sha256: string, data: ArrayBuffer): Promise<void>;
  push(req: PushRequest): Promise<PushResponse>;
  /** What an earlier push did; null if the server never applied it. */
  pushResult(id: string): Promise<PushResponse | null>;
}

/** What the device knows about one file. */
export interface FileRecord {
  /** Server blob this device last synced at this path. */
  blob: string;
  /** sha256 of the local content that corresponds to `blob`. */
  sha256: string;
  /** Local size and mtime when recorded, to skip re-hashing. */
  size: number;
  mtime: number;
}

export interface SyncState {
  version: 1;
  serverId: string | null;
  /** Server commit this device has applied everything up to. */
  head: string | null;
  files: Record<string, FileRecord>;
  /** Renames seen in Obsidian since the last push (from -> to). */
  renames: { from: string; to: string }[];
  /** A push that was sent but whose outcome isn't recorded here yet. */
  inflight?: { id: string; changes: PushChange[]; renames: { from: string; to: string }[] };
  /** The ignore rules `head` was reached with. When they change, files that
   *  were left out before have to be looked at again. */
  scope?: string;
}

export interface StateStore {
  load(): Promise<SyncState | null>;
  save(state: SyncState): Promise<void>;
}

export function emptyState(): SyncState {
  return { version: 1, serverId: null, head: null, files: {}, renames: [] };
}
