// Wire types. Mirror of crates/vaultd-core/src/protocol.rs; see
// docs/PROTOCOL.md. Keep the two in step and bump PROTOCOL_VERSION on any
// incompatible change.

export const PROTOCOL_VERSION = 1;

export interface Hello {
  protocol: number;
  server_version: string;
  server_id: string;
  device: string;
  head: string | null;
  stopped: string | null;
  reset: boolean;
  /** Largest file the server accepts (absent on older servers). */
  max_upload_bytes?: number;
  /** Something the owner should look at, e.g. a failing mirror. */
  warning?: string;
}

export interface LfsRef {
  oid: string;
  size: number;
}

/** When a file was last changed and created (ms since 1970), as far as known.
 *  Only for show: no version of a file is ever chosen by its date. */
export interface FileDates {
  mtime?: number;
  ctime?: number;
}

/** Body of `POST /dates` is `{ files: KnownDates[] }`. */
export interface KnownDates extends FileDates {
  path: string;
  blob: string;
}

export type RemoteChange =
  | ({ op: "upsert"; path: string; blob: string; size: number; lfs?: LfsRef } & FileDates)
  | { op: "delete"; path: string };

export interface ChangesResponse {
  head: string | null;
  full: boolean;
  changes: RemoteChange[];
}

/** `prev`: the blobs from before `base` (oldest first), when that was
 *  downloaded only a moment ago. The server works out which of them the text
 *  was made from. */
export type PushChange =
  | ({ op: "upsert"; path: string; base: string | null; prev?: string[]; sha256: string; size: number } & FileDates)
  | { op: "delete"; path: string; base: string }
  | ({ op: "rename"; from: string; path: string; base: string; prev?: string[]; sha256: string; size: number } & FileDates);

export interface PushRequest {
  protocol: number;
  /** Random id, to ask for the outcome again if the response is lost. */
  id?: string;
  changes: PushChange[];
  message?: string;
}

export type Status =
  | "applied"
  | "unchanged"
  | "merged"
  | "kept"
  | "marked"
  | "conflict"
  | "conflict_copy"
  | "moved"
  | "blocked";

export interface PushResult {
  path: string;
  status: Status;
  blob: string | null;
  lfs?: LfsRef;
  accepted: boolean;
  /** Blob id of what this device sent for the path. */
  sent?: string;
  /** Why a "blocked" file wasn't stored. */
  reason?: string;
}

export interface PushResponse {
  head: string | null;
  results: PushResult[];
}

export interface ErrorBody {
  error: string;
  message: string;
}
