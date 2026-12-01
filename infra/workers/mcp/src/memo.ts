import { Buffer } from "node:buffer";
import { encodePacked, keccak256, type Address, type Hex } from "viem";

export const MAX_MEMO_BYTES = 32 * 1024;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const domain = encoder.encode("yld-mcp/memo/v1");

export class MemoError extends Error {}

export function memoId(chainId: number, account: Address) {
  return keccak256(
    encodePacked(["uint256", "address"], [BigInt(chainId), account]),
  );
}

async function memoKey(id: Hex, secret: string) {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: domain, info: encoder.encode(id) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function decrypt(key: CryptoKey, stored: string) {
  try {
    const bytes = Buffer.from(stored, "base64");
    if (
      bytes.length < IV_BYTES + TAG_BYTES ||
      bytes.toString("base64") !== stored
    )
      throw new Error("Invalid memo encoding");
    return decoder.decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES) },
        key,
        bytes.subarray(IV_BYTES),
      ),
    );
  } catch {
    throw new MemoError("Unable to decrypt the stored memo");
  }
}

function storedMemo(db: D1Database, id: Hex) {
  return db
    .prepare("SELECT md FROM memos WHERE id = ?")
    .bind(id)
    .first<string>("md");
}

export async function readMemo(db: D1Database, id: Hex, secret: string) {
  const stored = await storedMemo(db, id);
  if (stored === null) return "";
  return decrypt(await memoKey(id, secret), stored);
}

export async function updateMemo(
  db: D1Database,
  id: Hex,
  secret: string,
  md: string,
) {
  const bytes = encoder.encode(md);
  if (bytes.length > MAX_MEMO_BYTES)
    throw new MemoError(`Memo exceeds ${MAX_MEMO_BYTES} UTF-8 bytes`);
  if (decoder.decode(bytes) !== md)
    throw new MemoError("Memo must contain valid Unicode text");

  const key = await memoKey(id, secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    bytes,
  );
  const ciphertext = Buffer.concat([iv, new Uint8Array(encrypted)]).toString(
    "base64",
  );

  const write = db.prepare(`
    INSERT INTO memos (id, md) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET md = excluded.md WHERE memos.md = ?
  `);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await storedMemo(db, id);
    if (stored !== null) await decrypt(key, stored);
    // If the row changed in the meantime, authenticate its latest value before retrying.
    const { meta } = await write.bind(id, ciphertext, stored).run();
    if (meta.changes === 1) return;
  }
  throw new MemoError("Memo changed during the update. Retry the update.");
}
