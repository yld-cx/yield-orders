import { hexToBytes, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const encoder = new TextEncoder();
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64url = (bytes: Uint8Array) =>
  base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

export class CredentialError extends Error {}
export class EncryptionKeyError extends Error {}

async function encryptionKey(secret: string | undefined) {
  if (!secret || !/^[A-Za-z0-9+/]{43}=$/.test(secret))
    throw new EncryptionKeyError("Signer encryption unavailable");
  const key = Uint8Array.from(atob(secret), (character) =>
    character.charCodeAt(0),
  );
  if (key.length !== 32 || base64(key) !== secret)
    throw new EncryptionKeyError("Signer encryption unavailable");
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export const SIGNER_VERSION = "v1";
const signerPrefix = `${SIGNER_VERSION}.`;
export const signerCredentialPattern = new RegExp(
  `^${SIGNER_VERSION}\\.[A-Za-z0-9_-]{80}$`,
);

function decodePayload(payload: string) {
  if (!/^[A-Za-z0-9_-]{80}$/.test(payload))
    throw new CredentialError("Invalid credential");
  const bytes = Uint8Array.from(
    atob(payload.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0),
  );
  if (base64url(bytes) !== payload)
    throw new CredentialError("Invalid credential");
  return bytes;
}

async function encrypt(
  key: CryptoKey,
  purpose: string,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode(purpose),
      tagLength: 128,
    },
    key,
    bytes,
  );
  const result = new Uint8Array(iv.length + encrypted.byteLength);
  result.set(iv);
  result.set(new Uint8Array(encrypted), iv.length);
  return `${signerPrefix}${base64url(result)}`;
}

async function decrypt(
  key: CryptoKey,
  purpose: string,
  payload: string,
) {
  try {
    const bytes = decodePayload(payload);
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: encoder.encode(purpose),
          tagLength: 128,
        },
        key,
        bytes.slice(12),
      ),
    );
  } catch {
    throw new CredentialError("Invalid credential");
  }
}

const signerPurpose = (chainId: number) =>
  `yld-mcp/signer/${SIGNER_VERSION}/${chainId}`;

export async function createSigner(
  secret: string | undefined,
  chainId: number,
) {
  const key = await encryptionKey(secret);
  const privateKey = generatePrivateKey();
  return {
    address: privateKeyToAccount(privateKey).address,
    secret: await encrypt(
      key,
      signerPurpose(chainId),
      Uint8Array.from(hexToBytes(privateKey)),
    ),
  };
}

export async function readSigner(
  secret: string | undefined,
  credential: string,
  chainId: number,
) {
  const key = await encryptionKey(secret);
  if (!signerCredentialPattern.test(credential))
    throw new CredentialError("Invalid credential");
  const privateKey = await decrypt(
    key,
    signerPurpose(chainId),
    credential.slice(signerPrefix.length),
  );
  if (privateKey.length !== 32) throw new CredentialError("Invalid credential");
  try {
    return privateKeyToAccount(toHex(privateKey));
  } catch {
    throw new CredentialError("Invalid credential");
  }
}
