export const IPFS_GATEWAY_ORIGIN = "https://ipfs.io";

const MAX_URI_LENGTH = 2048;
const unsafeUriCharacters = /[\s\u0000-\u001f\u007f\\]/;
const base32 = "abcdefghijklmnopqrstuvwxyz234567";
const base36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function httpsContentUrl(value: unknown): URL | undefined {
  if (
    typeof value !== "string" ||
    value.length > MAX_URI_LENGTH ||
    !URL.canParse(value)
  )
    return;
  const url = new URL(value);
  if (url.protocol === "https:" && !url.username && !url.password) return url;
}

function decodeRadix(value: string, alphabet: string): Uint8Array | undefined {
  if (value[0] === alphabet[0]) return;
  const radix = BigInt(alphabet.length);
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return;
    number = number * radix + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number) {
    bytes.push(Number(number & 255n));
    number >>= 8n;
  }
  return Uint8Array.from(bytes.reverse());
}

function decodeCidV1(cid: string): Uint8Array | undefined {
  const prefix = cid[0];
  const value = cid.slice(1);
  if (prefix === "z") return decodeRadix(value, base58);
  if (prefix === "k") return decodeRadix(value, base36);
  if (prefix === "K") return decodeRadix(value, base36.toUpperCase());
  if (prefix !== "b" && prefix !== "B" && prefix !== "f" && prefix !== "F")
    return;
  const alphabet =
    prefix === "b" || prefix === "B" ? base32 : "0123456789abcdef";
  const width = alphabet.length === 32 ? 5 : 4;
  const digits =
    prefix === "B" || prefix === "F" ? alphabet.toUpperCase() : alphabet;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of value) {
    const digit = digits.indexOf(char);
    if (digit < 0) return;
    buffer = (buffer << width) | digit;
    bits += width;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(buffer >>> bits);
      buffer &= (1 << bits) - 1;
    }
  }
  if (bits < width && buffer === 0) return Uint8Array.from(bytes);
}

function validCid(cid: string): boolean {
  if (cid.startsWith("Qm")) {
    if (cid.length !== 46) return false;
    const multihash = decodeRadix(cid, base58);
    return (
      multihash?.length === 34 && multihash[0] === 0x12 && multihash[1] === 0x20
    );
  }
  const bytes = decodeCidV1(cid);
  if (!bytes) return false;
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; offset < bytes.length && shift <= 49; shift += 7) {
      const byte = bytes[offset++]!;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) {
        if ((shift === 0 || byte > 0) && Number.isSafeInteger(value))
          return value;
        return;
      }
    }
  };
  if (varint() !== 1 || !varint() || varint() === undefined) return false;
  // The multihash length must account for the remainder of the CID.
  const hashLength = varint();
  return hashLength === bytes.length - offset;
}

export function ipfsGatewayUrl(value: unknown): URL | undefined {
  if (
    typeof value !== "string" ||
    value.length > MAX_URI_LENGTH ||
    unsafeUriCharacters.test(value)
  )
    return;
  const match = /^ipfs:\/\/([a-z0-9]{1,256})(\/[^?#]*)?$/i.exec(value);
  if (!match) return;
  const [, cid = "", path = ""] = match;
  try {
    if (!validCid(cid)) return;
    for (const segment of path.split("/")) {
      const decoded = decodeURIComponent(segment);
      if (/^(?:\.|\.\.)$|[/%\\\u0000-\u001f\u007f]/.test(decoded)) return;
    }
    return new URL(`${IPFS_GATEWAY_ORIGIN}/ipfs/${cid}${path}`);
  } catch {
    return;
  }
}

export function validTokenImageUri(value: unknown): string | undefined {
  if (
    typeof value === "string" &&
    (httpsContentUrl(value) || ipfsGatewayUrl(value))
  )
    return value;
}
