const { readFileSync } = require('node:fs')
const path = require('node:path')
const execSync = require('node:child_process').execSync

/**
 * Allows to define which sdk_version to send to the intake.
 */
const BUILD_MODES = [
  // Used while developing. This is the default if the BUILD_MODE environment variable is empty.
  'dev',

  // Used for public releases.
  'release',

  // Used on staging and production Datadog web app.
  'canary',
]

/**
 * Allows to define which sdk setup to send to the telemetry.
 */
const SDK_SETUPS = ['npm', 'cdn']

const buildEnvCache = new Map()

const buildEnvFactories = {
  SDK_VERSION: () => {
    switch (getBuildMode()) {
      case 'release':
        return getPackageVersion()
      case 'canary': {
        const commitSha1 = execSync('git rev-parse HEAD').toString().trim()
        // TODO when tags would allow '+' characters
        //  use build separator (+) instead of prerelease separator (-)
        return `${getPackageVersion()}-${commitSha1}`
      }
      default:
        return 'dev'
    }
  },
  SDK_SETUP: () => getSdkSetup(),
  BUILD_FLOOR: () => {
    switch (getBuildMode()) {
      case 'release':
      case 'canary':
        return getReleaseBuildFloor()
      default:
        return 0
    }
  },
}

/**
 * The response-signing build floor is this many seconds before the release commit. The commit time comes from the
 * clock of the machine that made the commit; the margin keeps a clock that is a few hours fast (for example a local
 * time zone set as UTC) from putting the floor after the real release time.
 */
const BUILD_FLOOR_MARGIN_SECONDS = 24 * 60 * 60

module.exports = {
  buildEnvKeys: Object.keys(buildEnvFactories),

  getBuildEnvValue: (key) => {
    // BUILD_FLOOR is 0 in dev builds: test for a cached key, not for a truthy value.
    if (!buildEnvCache.has(key)) {
      buildEnvCache.set(key, buildEnvFactories[key]())
    }
    return buildEnvCache.get(key)
  },

  BUILD_FLOOR_MARGIN_SECONDS,
}

/**
 * The lowest time, in Unix seconds, that the browser response-signing verifier uses as the device clock. It is the
 * committer time of HEAD minus BUILD_FLOOR_MARGIN_SECONDS, and never later than the build machine clock minus that
 * margin. A release build fails if git cannot give the commit time.
 */
function getReleaseBuildFloor() {
  const output = execSync('git show -s --format=%ct HEAD').toString().trim()
  const commitSeconds = Number(output)
  if (!Number.isSafeInteger(commitSeconds) || commitSeconds <= 0) {
    throw new Error(`Invalid commit time "${output}" for the response-signing build floor`)
  }
  const buildSeconds = Math.floor(Date.now() / 1000)
  return Math.min(commitSeconds, buildSeconds) - BUILD_FLOOR_MARGIN_SECONDS
}

function getBuildMode() {
  if (!process.env.BUILD_MODE) {
    return BUILD_MODES[0]
  }
  if (BUILD_MODES.includes(process.env.BUILD_MODE)) {
    return process.env.BUILD_MODE
  }
  console.log(`Invalid build mode "${process.env.BUILD_MODE}". Possible build modes are: ${BUILD_MODES.join(', ')}`)
  process.exit(1)
}

function getSdkSetup() {
  if (!process.env.SDK_SETUP) {
    return SDK_SETUPS[0] // npm
  }
  if (SDK_SETUPS.includes(process.env.SDK_SETUP)) {
    return process.env.SDK_SETUP
  }
  console.log(`Invalid SDK setup "${process.env.SDK_SETUP}". Possible SDK setups are: ${SDK_SETUPS.join(', ')}`)
  process.exit(1)
}

function getPackageVersion() {
  // Workspace scripts run from the package directory for both tsc and webpack builds.
  const packageJsonPath = path.resolve(process.cwd(), 'package.json')
  const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`Missing or invalid version in ${packageJsonPath}`)
  }
  return version
}
