import type { ConfigurationLoadPhase } from '../transport/configurationLoad'

/** Provisional cross-SDK default. Change the browser default in this one place. */
export const DEFAULT_INITIALIZATION_TIMEOUT_MS = 30_000
const MAX_TIMER_DELAY = 2_147_483_647
const phaseOrder = { load: 0, parse: 1, install: 2 }

/** Bounds the readiness wait, never the background operation. Uses elapsed time to avoid deadline overflow. */
export function createInitializationDeadline(limitMs: number, onExhausted: () => void) {
  const startedAt = Date.now()
  const monotonicStart = performance.now()
  let exhausted = false
  let finished = false
  let stopped = false
  let phaseReached: ConfigurationLoadPhase | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectTimeout!: (error: Error) => void
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  // A synchronous phase transition can cross the deadline before wait() attaches its race.
  void timeout.catch(() => undefined)
  const elapsed = () => performance.now() - monotonicStart
  function check() {
    if (stopped || finished || exhausted || limitMs === 0 || elapsed() < limitMs) return
    exhausted = true
    clearTimeout(timer)
    const error = new Error(`Initialization timeout after ${limitMs}ms`)
    error.name = 'TimeoutError'
    rejectTimeout(error)
    onExhausted()
  }
  function arm() {
    check()
    if (stopped || finished || exhausted || limitMs === 0) return
    timer = setTimeout(arm, Math.min(MAX_TIMER_DELAY, limitMs - elapsed()))
  }
  let armed = false
  return {
    start() {
      if (!armed) {
        armed = true
        arm()
      }
    },
    startedAt,
    monotonicStart,
    limitMs,
    get exhausted() {
      return exhausted
    },
    get finished() {
      return finished
    },
    get stopped() {
      return stopped
    },
    get phaseReached() {
      return phaseReached
    },
    check,
    enterPhase(phase: ConfigurationLoadPhase) {
      // Account for synchronous work in the previous phase before advancing the frontier.
      check()
      if (!stopped && !finished && (phaseReached === undefined || phaseOrder[phase] > phaseOrder[phaseReached]))
        phaseReached = phase
    },
    finish() {
      check()
      finished = true
      clearTimeout(timer)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    wait<T>(operation: Promise<T>): Promise<T> {
      check()
      return Promise.race([timeout, operation])
    },
  }
}
export type InitializationDeadline = ReturnType<typeof createInitializationDeadline>
