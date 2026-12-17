import { DatadogProvider } from '@datadog/openfeature-browser'
import { OpenFeature, ProviderEvents } from '@openfeature/web-sdk'

function input(id: string): HTMLInputElement {
  const element = document.getElementById(id)
  if (!(element instanceof HTMLInputElement)) throw new Error(`Missing input: ${id}`)
  return element
}

function show(message: string) {
  const element = document.getElementById('status')
  if (element) element.textContent = message
}

const form = document.getElementById('setup')
const scenario = document.getElementById('scenario')
const start = document.getElementById('start')
if (
  !(form instanceof HTMLFormElement) ||
  !(scenario instanceof HTMLSelectElement) ||
  !(start instanceof HTMLButtonElement)
) {
  throw new Error('Missing diagnostic harness controls')
}

let provider: DatadogProvider | undefined
const nativeFetch = globalThis.fetch.bind(globalThis)
form.addEventListener('submit', (event) => {
  event.preventDefault()
  void initialize()
})

async function initialize() {
  if (!(start instanceof HTMLButtonElement) || !(scenario instanceof HTMLSelectElement)) return
  start.disabled = true
  const mode = scenario.value
  show('Initializing; inspect the network panel. Intake acceptance is not proof of storage.')
  try {
    await provider?.onClose()
    provider = new DatadogProvider({
      clientToken: input('token').value,
      applicationId: input('application').value || undefined,
      env: input('environment').value,
      initializationTimeoutMs: Number(input('initialization-timeout').value),
      refetchAfter: input('reuse-cache').checked ? 60_000 : 0,
      site: 'datad0g.com',
      enableFlagEvaluationTracking: input('evaluations').checked,
      trackExposures: false,
      enableRumFeatureFlagTracking: false,
      flagConfigurationFetch: async (url, options) => {
        if (mode === 'failure') throw new TypeError('Deliberate configuration-only failure')
        if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 35_000))
        return nativeFetch(url, options)
      },
    })
    provider.events.addHandler(ProviderEvents.Ready, () =>
      show(`Provider recovered. Provider status: ${provider?.status}.`)
    )
    await OpenFeature.setProviderAndWait(provider)
    show(`Initialization completed. Provider status: ${provider.status}. Check remote evidence separately.`)
  } catch {
    show(
      'Initialization failed. Inspect the configuration request in the network panel; remote evidence may be unavailable.'
    )
  } finally {
    start.disabled = false
  }
}

document.getElementById('evaluate')?.addEventListener('click', () => {
  const details = OpenFeature.getClient().getBooleanDetails(input('flag').value, false)
  show(JSON.stringify(details, null, 2))
})

document.getElementById('close')?.addEventListener('click', () => {
  void OpenFeature.close().then(() => show('Provider closed; queued diagnostic delivery is best effort.'))
})
