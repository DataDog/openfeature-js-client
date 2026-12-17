import { base64Encode } from '@bufbuild/protobuf/wire'

const CHUNK = 0x8000

/** Standard base64 with padding, identical to protobuf-es `base64Encode`, but native-speed where `btoa` exists. */
export function encodeBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') return base64Encode(bytes)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + CHUNK) as unknown as number[])
  }
  return btoa(binary)
}
