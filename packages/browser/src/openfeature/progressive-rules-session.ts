import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { AllFlagsLoadedOutcome } from '@datadog/flagging-core/rules-based'
import type { ProgressiveRulesFetch } from '../transport/progressiveRules'

export const DEFAULT_INIT_TIMEOUT_MS = 5000

export interface ProgressiveSessionHooks {
  /** False once a newer load or `close` replaced this one; nothing more is installed or reported. */
  current(): boolean
  /** Installs the configuration that makes the provider ready. Emits no `ConfigurationChanged`. */
  installReady(
    configuration: FlagsConfiguration,
    readyWhen: ProgressiveRulesFetch['providerReadyWhen'],
    cut?: boolean
  ): void
  /** Installs the full configuration after an `initialFlagsLoaded` ready. Emits the one `ConfigurationChanged`. */
  installFull(configuration: FlagsConfiguration): void
  stale(): void
  error(error: Error): void
  settle(outcome: AllFlagsLoadedOutcome): void
}

/**
 * Runs the provider side of one progressive load: ready at the initial flags or the full set (by `providerReadyWhen`),
 * the init timeout, the full install, and STALE (`initialFlagsLoaded`) or ERROR (`allFlagsLoaded`) after a cut.
 * Resolves when ready. Rejects when no flags arrived, or, for `allFlagsLoaded`, when the stream was cut: the initial
 * flags stay installed and evaluate as an error.
 */
export async function runProgressiveSession(
  loading: Promise<ProgressiveRulesFetch>,
  initTimeoutMs: number,
  hooks: ProgressiveSessionHooks
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  if (initTimeoutMs > 0 && Number.isFinite(initTimeoutMs)) {
    timer = setTimeout(() => {
      if (hooks.current()) hooks.error(new Error(`The flag configuration was not ready after ${initTimeoutMs} ms`))
    }, initTimeoutMs)
  }

  let load: ProgressiveRulesFetch
  let ready: FlagsConfiguration
  try {
    load = await loading
    ready = await load.ready
  } catch (error) {
    clearTimeout(timer)
    hooks.settle('failed')
    throw error
  }
  clearTimeout(timer)
  if (!hooks.current()) return

  if (load.providerReadyWhen === 'allFlagsLoaded') {
    const outcome = await load.outcome
    if (!hooks.current()) return
    hooks.settle(outcome)
    hooks.installReady(ready, load.providerReadyWhen, outcome === 'partial')
    if (outcome === 'partial') throw new Error(PARTIAL_MESSAGE)
    return
  }

  hooks.installReady(ready, load.providerReadyWhen)
  void Promise.all([load.full, load.outcome]).then(([full, outcome]) => {
    if (!hooks.current()) return
    if (full && full !== ready) hooks.installFull(full)
    hooks.settle(outcome)
    if (outcome === 'partial') hooks.stale()
  })
}

const PARTIAL_MESSAGE = 'The flag configuration stream ended before all flags were loaded'
