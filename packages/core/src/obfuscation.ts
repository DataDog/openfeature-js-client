import SparkMD5 from 'spark-md5'
import { md5OfBytes } from './md5'

// SparkMD5 hashes a string at about 11 MB/s; a configuration wire string is hundreds of KB.
const FAST_PATH_MIN_LENGTH = 4096

export function getMD5Hash(input: string, salt = ''): string {
  if (input.length + salt.length >= FAST_PATH_MIN_LENGTH) {
    const bytes = asciiBytes(salt + input)
    if (bytes) return md5OfBytes(bytes)
  }
  return new SparkMD5().append(salt).append(input).end()
}

// Non-ASCII input keeps SparkMD5 so UTF-8 conversion (and its errors on lone surrogates) stay unchanged.
function asciiBytes(value: string): Uint8Array | undefined {
  const bytes = new Uint8Array(value.length)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7f) return undefined
    bytes[i] = code
  }
  return bytes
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
