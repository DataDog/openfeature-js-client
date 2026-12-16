import { md5OfBytes } from './md5'

// Same UTF-8 conversion as spark-md5, which this replaces: lone surrogates throw a URIError.
function toByteString(value: string): string {
  // biome-ignore lint/suspicious/noExplicitAny: unescape is deprecated but is the byte-string step spark-md5 used
  return /[\u0080-\uFFFF]/.test(value) ? (globalThis as any).unescape(encodeURIComponent(value)) : value
}

export function getMD5Hash(input: string, salt = ''): string {
  const saltBytes = toByteString(salt)
  const inputBytes = toByteString(input)
  const bytes = new Uint8Array(saltBytes.length + inputBytes.length)
  for (let i = 0; i < saltBytes.length; i++) bytes[i] = saltBytes.charCodeAt(i)
  for (let i = 0; i < inputBytes.length; i++) bytes[saltBytes.length + i] = inputBytes.charCodeAt(i)
  return md5OfBytes(bytes)
}

/**
 * Builds a storage key suffix from an API key.
 * @param apiKey - The API key to build the suffix from
 * @returns A string suffix for storage keys
 * @public
 */
export function buildStorageKeySuffix(apiKey: string): string {
  // Note that we hash the API key and use the first 16 characters of the digest.
  const hashed = getMD5Hash(apiKey)
  return hashed.slice(0, 16)
}
