/**
 * OpenSSL-compatible AES decryption from a passphrase, in plain TypeScript.
 *
 * FilmizleTV's embed hosts (vidmixi and the other "bePlayer" players) hand the
 * player a CryptoJS-encrypted blob: `bePlayer('<passphrase>', '{"ct","iv","s"}')`.
 * CryptoJS, given a string key, treats it as an OpenSSL passphrase and derives
 * the AES key + IV from it and the salt with EVP_BytesToKey (MD5, one round),
 * exactly as `openssl enc -aes-256-cbc` does. React Native has no WebCrypto and
 * a crypto module would be native (not OTA-deliverable), so the key derivation
 * and the MD5 it needs live here; the block cipher itself is `aesCbcDecrypt`.
 *
 * Only decryption is needed. See `decryptBePlayerPayload` in WebPlayerService.
 */

import { aesCbcDecrypt } from "./aesCbc";

// ─── MD5 ────────────────────────────────────────────────────────────
// A plain MD5 over a byte array, returning the 16-byte digest. EVP_BytesToKey
// is the only caller, and it always MD5s short inputs (passphrase + salt).

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  return k;
})();

function rotl32(value: number, shift: number): number {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

export function md5(message: Uint8Array): Uint8Array {
  const originalBits = message.length * 8;

  // Pad: 0x80, then zeros, then the 64-bit little-endian bit length.
  const paddedLength = ((message.length + 8) >> 6 << 6) + 64;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(message);
  bytes[message.length] = 0x80;
  // Length in bits as a 64-bit little-endian integer (low 32 bits suffice for
  // our short inputs, but write both words for correctness).
  const lenLo = originalBits >>> 0;
  const lenHi = Math.floor(originalBits / 4294967296) >>> 0;
  bytes[paddedLength - 8] = lenLo & 0xff;
  bytes[paddedLength - 7] = (lenLo >>> 8) & 0xff;
  bytes[paddedLength - 6] = (lenLo >>> 16) & 0xff;
  bytes[paddedLength - 5] = (lenLo >>> 24) & 0xff;
  bytes[paddedLength - 4] = lenHi & 0xff;
  bytes[paddedLength - 3] = (lenHi >>> 8) & 0xff;
  bytes[paddedLength - 2] = (lenHi >>> 16) & 0xff;
  bytes[paddedLength - 1] = (lenHi >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      m[i] = (bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0;
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + MD5_K[i] + m[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl32(f, MD5_S[i])) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const words = [a0, b0, c0, d0];
  for (let i = 0; i < 4; i++) {
    out[i * 4] = words[i] & 0xff;
    out[i * 4 + 1] = (words[i] >>> 8) & 0xff;
    out[i * 4 + 2] = (words[i] >>> 16) & 0xff;
    out[i * 4 + 3] = (words[i] >>> 24) & 0xff;
  }
  return out;
}

// ─── EVP_BytesToKey ─────────────────────────────────────────────────

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * OpenSSL's EVP_BytesToKey with MD5 and one iteration (CryptoJS's default):
 * D_1 = MD5(passphrase ‖ salt); D_i = MD5(D_{i-1} ‖ passphrase ‖ salt); the
 * key then the IV are taken from D_1‖D_2‖…
 */
export function evpBytesToKey(
  passphrase: Uint8Array,
  salt: Uint8Array,
  keyLen: number,
  ivLen: number
): { key: Uint8Array; iv: Uint8Array } {
  let derived: Uint8Array = new Uint8Array(0);
  let block: Uint8Array = new Uint8Array(0);
  while (derived.length < keyLen + ivLen) {
    block = md5(concatBytes(block, passphrase, salt));
    derived = concatBytes(derived, block);
  }
  const key = new Uint8Array(keyLen);
  const iv = new Uint8Array(ivLen);
  key.set(derived.subarray(0, keyLen));
  iv.set(derived.subarray(keyLen, keyLen + ivLen));
  return { key, iv };
}

// ─── Public entry ───────────────────────────────────────────────────

function hexToBytes(hex: string): Uint8Array | null {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

/**
 * Decrypt a CryptoJS salted payload `{ ct (base64), s (hex salt) }` under a
 * string passphrase, AES-256-CBC. Returns the plaintext bytes, or null if the
 * inputs are malformed or the unpadding fails. `ciphertextToBytes` is injected
 * so this module needs no base64 decoder of its own (the caller already has
 * one that matches the rest of WebPlayerService).
 */
export function decryptOpenSslAes(
  passphrase: string,
  saltHex: string,
  ciphertext: Uint8Array
): Uint8Array | null {
  const salt = hexToBytes(saltHex);
  if (!salt || salt.length !== 8) return null;
  const pass = Uint8Array.from(passphrase, (ch) => ch.charCodeAt(0) & 0xff);
  const { key, iv } = evpBytesToKey(pass, salt, 32, 16);
  const plain = aesCbcDecrypt(ciphertext, key, iv);
  return plain?.length ? plain : null;
}
