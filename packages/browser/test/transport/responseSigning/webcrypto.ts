/** WebCrypto for the response signing tests. */
import { webcrypto } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'

/** Install Node WebCrypto and TextEncoder for the test file, and restore the previous crypto after it. */
export function useNodeWebCrypto(): void {
  const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
    Object.assign(globalThis, { TextEncoder, TextDecoder })
  })
  afterAll(() => Object.defineProperty(globalThis, 'crypto', previousCrypto))
}

export function bytes(value: ArrayBuffer | ArrayBufferView): Buffer<ArrayBuffer> {
  return ArrayBuffer.isView(value)
    ? Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    : Buffer.from(new Uint8Array(value))
}

// jsdom realms: copy the bytes into Node buffers before native WebCrypto reads them.
export const cryptoBridge = {
  getRandomValues: (array: Uint8Array) => {
    array.set(webcrypto.getRandomValues(Buffer.alloc(array.length)))
    return array
  },
  subtle: {
    digest: (algorithm: AlgorithmIdentifier, data: ArrayBuffer) => webcrypto.subtle.digest(algorithm, bytes(data)),
    importKey: (
      format: 'raw',
      data: ArrayBuffer,
      algorithm: EcKeyImportParams,
      extractable: boolean,
      usages: KeyUsage[]
    ) => webcrypto.subtle.importKey(format, bytes(data), algorithm, extractable, usages),
    verify: (algorithm: EcdsaParams, key: CryptoKey, signature: ArrayBuffer, data: ArrayBuffer) =>
      webcrypto.subtle.verify(algorithm, key, bytes(signature), bytes(data)),
  },
}
