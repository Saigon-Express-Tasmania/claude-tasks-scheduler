// Builds the Android app: npm run android [-- --install] [-- --debug]
//   --install  puts it on the phone that is connected with USB debugging
//   --debug    a second app that can be inspected and may use http://localhost
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { writeIcons } from './icons.ts'

const web = path.resolve(import.meta.dirname, '..')
const project = path.join(web, 'android')
const { values: options } = parseArgs({ options: { install: { type: 'boolean' }, debug: { type: 'boolean' } } })

const stop = (message: string): never => { console.error(`\n${message}`); process.exit(1) }
const step = (text: string) => console.log(`\n▸ ${text}`)
const run = (command: string, args: string[], { cwd = web, env = {} }: { cwd?: string; env?: Record<string, string> } = {}) => {
  try { execFileSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' }) } catch { stop(`${path.basename(command)} failed. See the message above.`) }
}
const firstDirectory = (candidates: (string | undefined)[], fits: (dir: string) => boolean) => candidates.find((dir) => dir && fs.existsSync(dir) && fits(dir))

const MIN_JAVA = 21
const java = firstDirectory([
  process.env.JAVA_HOME,
  '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
  path.join(os.homedir(), 'Applications/Android Studio.app/Contents/jbr/Contents/Home'),
  '/opt/android-studio/jbr', '/snap/android-studio/current/jbr', path.join(os.homedir(), 'android-studio/jbr'),
], (dir) => {
  const release = path.join(dir, 'release')
  return fs.existsSync(release) && Number(/JAVA_VERSION="(\d+)/.exec(fs.readFileSync(release, 'utf8'))?.[1]) >= MIN_JAVA
}) ?? stop(`Java ${MIN_JAVA} or later was not found. Install Android Studio, or set JAVA_HOME.`)

const sdk = firstDirectory([
  process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Library/Android/sdk'), path.join(os.homedir(), 'Android/Sdk'),
], (dir) => fs.existsSync(path.join(dir, 'platform-tools'))) ?? stop('The Android SDK was not found. Install Android Studio and open it once, or set ANDROID_HOME.')
const tools = { JAVA_HOME: java, ANDROID_HOME: sdk }

/** An update is only accepted by the phone if it is signed with the same key. The key never enters the repository. */
function signingKey() {
  const dir = path.join(os.homedir(), '.config/claude-scheduler-android')
  const [store, settings] = [path.join(dir, 'release.p12'), path.join(dir, 'signing.properties')]
  if (fs.existsSync(store) && fs.existsSync(settings)) return
  if (fs.existsSync(store) || fs.existsSync(settings)) stop(`The signing key in ${dir} is incomplete. Restore the missing file from a backup, or delete the folder to start with a new key.`)
  step(`Creating your signing key in ${dir}. Keep a backup of this folder.`)
  const password = randomBytes(24).toString('hex')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  run(path.join(java, 'bin/keytool'), ['-genkeypair', '-keystore', store, '-storetype', 'PKCS12', '-alias', 'scheduler', '-keyalg', 'RSA', '-keysize', '3072',
    '-validity', '10950', '-dname', 'CN=Claude Scheduler', '-storepass:env', 'SCHEDULER_KEY_PASSWORD'], { env: { SCHEDULER_KEY_PASSWORD: password } })
  fs.chmodSync(store, 0o600)
  fs.writeFileSync(settings, `password=${password}\n`, { mode: 0o600 })
}

step('Icons')
writeIcons(web)
step('Dashboard')
run('npx', ['vite', 'build', '--mode', 'android', '--logLevel', 'warn'])
step('Android project')
run('npx', ['cap', 'sync', 'android'], { env: tools })
if (!options.debug) signingKey()
step('App')
const kind = options.debug ? 'debug' : 'release'
const { version } = JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8'))
// Minutes since 1970, because Android refuses updates with a lower number.
run(path.join(project, 'gradlew'), [options.debug ? 'assembleDebug' : 'assembleRelease', '--console=plain', '--quiet',
  `-PappVersionCode=${Math.floor(Date.now() / 60_000)}`, `-PappVersionName=${version}`], { cwd: project, env: tools })
const apk = path.join(project, options.debug ? 'claude-scheduler-debug.apk' : 'claude-scheduler.apk')
fs.copyFileSync(path.join(project, `app/build/outputs/apk/${kind}/app-${kind}.apk`), apk)

if (options.install) {
  step('Phone')
  run(path.join(sdk, 'platform-tools/adb'), ['install', '-r', apk])
}
console.log(`\nDone: ${apk} (${(fs.statSync(apk).size / 1e6).toFixed(1)} MB)`)
