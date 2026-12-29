// Interfaces the sync engine needs from its surroundings. The Obsidian
// plugin implements them with the vault API; tests implement them in memory.

import type { ChangesResponse, FileDates, Hello, KnownDates, LfsRef, PushChange, PushRequest, PushResponse } from "./protocol";

export interface FileStat {
  path: string;
  size: number;
  mtime: number;
  /** When it was created, if the disk knows. */
  ctime?: number;
}

/** The vault's files, by `/`-separated path relative to the vault root. */
export interface VaultFs {
  /** Every file that might be synced (the engine applies the ignore rules). */
  list(): Promise<FileStat[]>;
  read(path: string): Promise<ArrayBuffer>;
  /**
   * Writes a file, creating parent folders as needed, and returns its new
   * stat. `expect` is what must be there now: the content (`null`: no file).
   * If something else is there (the user just saved), nothing is written and
   * the result is null. This has to be one step for text files, or a save
   * between a check and the write would be lost. "unchecked" is for big
   * files the caller has checked by size and time. `dates` are set on the
   * file where possible; where not, that is no error.
   */
  write(path: string, data: ArrayBuffer, expect: ArrayBuffer | null | "unchecked", dates?: FileDates): Promise<FileStat | null>;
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
  /** Dates of files the server listed without any. */
  fillDates(files: KnownDates[]): Promise<void>;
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
  /** Hash the file at the next scan, even if size and mtime still fit. */
  check?: boolean;
  /**
   * Set when a download replaced the text here, until the file is seen
   * unchanged a moment later: the blobs from before it, and when. An open
   * editor may not have noticed the download yet, and its autosave then puts
   * the old text back with what was typed. Such a save is an edit of one
   * of `prev`, not of `blob`; taken for the latter it would undo the other device's
   * edit. The server finds out which it is.
   */
  prev?: string[];
  prevAt?: number;
}

/** What the server has at a path; `blob` null: nothing. */
export interface RemoteFile extends FileDates {
  blob: string | null;
  size?: number;
  lfs?: LfsRef;
}

/**
 * What the device remembers. At every moment, the server's tree at commit
 * `head` is: `todo[path]` where there is one, else `files[path].blob`, else
 * nothing. So whatever interrupts a sync, no remote change can be forgotten.
 */
export interface SyncState {
  version: 1;
  serverId: string | null;
  /** Server commit this device knows everything about. */
  head: string | null;
  /** What this device last had in common with the server, per file. */
  files: Record<string, FileRecord>;
  /** Remote changes known here but not (yet) applied. Written down before
   *  the first file is touched. */
  todo: Record<string, RemoteFile>;
  /** Versions whose writing here began and may not have ended: the file may
   *  hold only the first part of one. That is no edit (see settleTorn).
   *  `alone`: this device started over since, so the version is no longer
   *  known to be older than the server's. */
  writing?: Record<string, RemoteFile & { size: number; alone?: boolean }>;
  /** When a sync last finished (ms since 1970). */
  lastSync?: number;
  /** Renames seen in Obsidian since the last push (from -> to). */
  renames: { from: string; to: string }[];
  /** A push that was sent but whose outcome isn't recorded here yet. */
  inflight?: { id: string; changes: PushChange[]; renames: { from: string; to: string }[] };
  /** What the server had at `head` (blob, or null) at the paths that a push
   *  of ours changed since. Until `head` moves on, `files` is ahead of it. */
  ahead?: Record<string, string | null>;
  /** The ignore rules `head` was reached with. When they change, files that
   *  were left out before have to be looked at again. */
  scope?: string;
}

export interface StateStore {
  load(): Promise<SyncState | null>;
  save(state: SyncState): Promise<void>;
}

export function emptyState(): SyncState {
  return { version: 1, serverId: null, head: null, files: {}, todo: {}, renames: [] };
}
