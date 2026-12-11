// Host checks and the shared Mac benchmark lock.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { freemem, loadavg, totalmem } from 'node:os'

export const LOCK_DIR = '/tmp/ffe-perf-mac.lock'
const LOCK_RETRY_MS = 60_000
const MAX_LOAD = 6.0

function run(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Free memory as macOS reports it: free plus speculative pages. */
function freeMemoryBytes() {
  const vmStat = run('vm_stat', [])
  if (!vmStat) return freemem()
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? 16384)
  const pages = (label) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(vmStat)?.[1] ?? 0)
  return (pages('Pages free') + pages('Pages speculative')) * pageSize
}

export function hostSnapshot() {
  return {
    at: new Date().toISOString(),
    uptime: run('uptime', []),
    loadAverage1m: loadavg()[0],
    model: run('sysctl', ['-n', 'hw.model']),
    cpuBrand: run('sysctl', ['-n', 'machdep.cpu.brand_string']),
    ncpu: Number(run('sysctl', ['-n', 'hw.ncpu'])),
    memsizeBytes: Number(run('sysctl', ['-n', 'hw.memsize']) ?? totalmem()),
    freeMemoryBytes: freeMemoryBytes(),
    power: run('pmset', ['-g', 'batt'])?.split('\n')[0] ?? null,
    osVersion: run('sw_vers', ['-productVersion']),
  }
}

export function onAcPower() {
  return /AC Power/.test(run('pmset', ['-g', 'batt']) ?? '')
}

export function bootedSimulators() {
  const out = run('xcrun', ['simctl', 'list', 'devices', 'booted']) ?? ''
  return out.split('\n').filter((line) => /\(Booted\)/.test(line)).map((line) => line.trim())
}

export function runningEmulators() {
  const out = run('adb', ['devices']) ?? ''
  return out
    .split('\n')
    .slice(1)
    .filter((line) => /^emulator-\d+\s+device/.test(line))
    .map((line) => line.split(/\s+/)[0])
}

/** Takes the lock. It waits and retries every 60 s while another session holds it. */
export async function acquireLock(log, { allowEmulator } = {}) {
  for (;;) {
    const busy = [...bootedSimulators(), ...(allowEmulator ? [] : runningEmulators())]
    if (busy.length) {
      log(`Booted simulators or emulators: ${busy.join(', ')}. Retry in 60 s.`)
      await sleep(LOCK_RETRY_MS)
      continue
    }
    try {
      mkdirSync(LOCK_DIR)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let age = ''
      try {
        age = ` (held for ${Math.round((Date.now() - statSync(LOCK_DIR).mtimeMs) / 1000)} s)`
      } catch {}
      log(`Lock ${LOCK_DIR} is held by another session${age}. Retry in 60 s.`)
      await sleep(LOCK_RETRY_MS)
    }
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    rmSync(LOCK_DIR, { recursive: true, force: true })
    log(`Released lock ${LOCK_DIR}.`)
  }
  const onSignal = (signal) => {
    release()
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  process.once('exit', release)
  log(`Acquired lock ${LOCK_DIR}.`)
  try {
    await waitForQuietHost(log, { allowEmulator })
  } catch (error) {
    release()
    throw error
  }
  return release
}

/** Checks the fair-test rules. It waits for a low load average and fails on the other rules. */
export async function waitForQuietHost(log, { allowEmulator = false } = {}) {
  if (!onAcPower()) throw new Error('The Mac is not on AC power.')
  const simulators = bootedSimulators()
  if (simulators.length) throw new Error(`Booted simulators: ${simulators.join(', ')}`)
  const emulators = runningEmulators()
  if (emulators.length && !allowEmulator) throw new Error(`Running emulators: ${emulators.join(', ')}`)
  for (;;) {
    const load = loadavg()[0]
    if (load < MAX_LOAD) return
    log(`1-minute load average is ${load.toFixed(2)}. Wait until it is below ${MAX_LOAD}.`)
    await sleep(30_000)
  }
}

/** Median TCP connect time to host:443 over five attempts, in milliseconds. */
export async function tcpRttMs(host) {
  const times = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    await new Promise((resolve) => {
      const socket = connect({ host, port: 443 }, () => {
        times.push(performance.now() - start)
        socket.destroy()
        resolve()
      })
      socket.setTimeout(5000, () => {
        socket.destroy()
        resolve()
      })
      socket.on('error', () => resolve())
    })
  }
  times.sort((a, b) => a - b)
  return times.length ? times[Math.floor(times.length / 2)] : null
}
