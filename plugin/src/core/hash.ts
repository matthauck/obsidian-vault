// Hashes with WebCrypto, which Obsidian has on desktop and mobile.

function hex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", data));
}

/** The id git gives a file's content: sha1("blob <len>\0" + content). */
export async function gitBlobSha1(data: ArrayBuffer): Promise<string> {
  const header = new TextEncoder().encode(`blob ${data.byteLength}\0`);
  const buf = new Uint8Array(header.length + data.byteLength);
  buf.set(header, 0);
  buf.set(new Uint8Array(data), header.length);
  return hex(await crypto.subtle.digest("SHA-1", buf));
}
