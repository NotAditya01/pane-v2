import { bytesToHex as nobleBytesToHex, hexToBytes as nobleHexToBytes } from '@noble/hashes/utils';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Normalizes a Uint8Array or array-like byte sequence into a plain Uint8Array
 * using browser-native typed arrays only.
 */
export function toUint8Array(data: Uint8Array | ArrayLike<number>): Uint8Array {
  return data instanceof Uint8Array
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : Uint8Array.from(data);
}

/**
 * Encodes a UTF-8 string into bytes using the standard Web `TextEncoder`.
 */
export function utf8ToBytes(value: string): Uint8Array {
  return textEncoder.encode(value);
}

/**
 * Decodes UTF-8 bytes into a string using the standard Web `TextDecoder`.
 */
export function bytesToUtf8(bytes: Uint8Array | ArrayLike<number>): string {
  return textDecoder.decode(toUint8Array(bytes));
}

/**
 * Encodes bytes into a lowercase hexadecimal string.
 */
export function bytesToHex(bytes: Uint8Array | ArrayLike<number>): string {
  return nobleBytesToHex(toUint8Array(bytes));
}

/**
 * Decodes a hexadecimal string into a Uint8Array.
 */
export function hexToBytes(hex: string): Uint8Array {
  return nobleHexToBytes(hex);
}

/**
 * Decodes a standard base64 string into a Uint8Array using Web globals.
 */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Encodes bytes into a standard base64 string using Web globals.
 */
export function bytesToBase64(bytes: Uint8Array | ArrayLike<number>): string {
  const arr = toUint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) {
    binary += String.fromCharCode(arr[i]!);
  }
  return btoa(binary);
}
