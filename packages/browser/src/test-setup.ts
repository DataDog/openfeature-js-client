// Polyfill fetch for jsdom environment
import 'whatwg-fetch'

// Mock build environment globals for tests
// This value is set during regular builds.
Object.defineProperty(global, '__BUILD_ENV__SDK_VERSION__', {
  value: '1.0.0-test',
  writable: false,
})
Object.defineProperty(global, '__BUILD_ENV__BUILD_FLOOR__', {
  value: 0,
  writable: false,
})
