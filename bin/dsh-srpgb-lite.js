#!/usr/bin/env node
// dsh-srpgb-lite CLI: build native helper, doctor OCR/OneCore, install/uninstall $DSH_HOME/profiles/dsh-tui with backup.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureNativeBinary, NativeBridge, PKG_ROOT } from '../src/native-bridge.js'
import { resolveDataRoot } from '../src/index.js'

export const OFFICIAL_VOICE_BUNDLES = ['@deepseek-ai/dsh-experimental-voice-input-bundle', '@deepseek-ai/dsh-read-aloud-bundle']
const LEGACY_UNSCOPED_VOICE_BUNDLES = new Set(['dsh-experimental-voice-input-bundle', 'dsh-read-aloud-bundle'])

export function parseCliArgs(argv = process.argv.slice(2)) {
  const positionals = []
  let dshHome = '', skipBuild = false, withVoice = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--dsh-home') dshHome = String(argv[++i] || '').trim()
    else if (token.startsWith('--dsh-home=')) dshHome = token.slice('--dsh-home='.length).trim()
    else if (token === '--skip-build') skipBuild = true
    else if (token === '--with-voice') withVoice = true
    else positionals.push(token)
  }
  return { cmd: positionals[0] || 'help', target: positionals[1] || '', dshHome, skipBuild, withVoice }
}

export function resolveDshHome(env = process.env, explicitHome = '') {
  const val = String(explicitHome || env?.DSH_HOME || '').trim()
  if (val) return val
  throw new Error('缺少 DSH_HOME 环境变量且未传入 --dsh-home <dir>，拒绝写入用户主目录，请显式指定后重试。')
}

export function resolveProfileName(rawTarget = '', dshHome = '') {
  const trimmed = String(rawTarget || '').trim()
  if (!trimmed || trimmed === 'dsh-tui') return 'dsh-tui'
  if (trimmed === 'tui') {
    const std = join(dshHome, 'profiles', 'dsh-tui', 'package.json')
    const leg = join(dshHome, 'profiles', 'tui', 'package.json')
    return (existsSync(std) || !existsSync(leg)) ? 'dsh-tui' : 'tui'
  }
  return trimmed
}

function backupProfilePackageJson(dshHome, profileName, pkgFile, tag = 'install') {
  const d = new Date(), pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const backupDir = join(dshHome, 'backups', `dsh-srpgb-lite-${tag === 'uninstall' ? 'uninstall-' : ''}${profileName}-${stamp}-${Date.now()}`)
  mkdirSync(backupDir, { recursive: true })
  const backupFile = join(backupDir, 'package.json.bak')
  copyFileSync(pkgFile, backupFile)
  return { backupDir, backupFile }
}

function removeLinkOnly(linkPath) {
  let st
  try { st = lstatSync(linkPath) } catch { return false }
  if (!st.isSymbolicLink()) return false
  try { unlinkSync(linkPath) } catch { rmdirSync(linkPath) }
  return true
}

function linkProfilePackage(profileDir, pkgFile) {
  const nmDir = join(profileDir, 'node_modules')
  mkdirSync(nmDir, { recursive: true })
  const linkPath = join(nmDir, 'dsh-srpgb-lite')
  let st = null
  try { st = lstatSync(linkPath) } catch { /* absent */ }
  if (st) {
    if (!st.isSymbolicLink()) throw new Error(`拒绝覆盖非符号链接目录: ${linkPath}`)
    removeLinkOnly(linkPath)
  }
  symlinkSync(PKG_ROOT, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  const resolvedPkg = createRequire(pkgFile).resolve('dsh-srpgb-lite/package.json')
  return { linkPath, resolvedPkg }
}

export function installToProfile(rawProfile = 'dsh-tui', { env = process.env, dshHome = '', skipBuild = false, withVoice = false } = {}) {
  const home = resolveDshHome(env, dshHome)
  const profileName = resolveProfileName(rawProfile, home)
  const profileDir = join(home, 'profiles', profileName)
  const pkgFile = join(profileDir, 'package.json')
  if (!existsSync(pkgFile)) throw new Error(`未找到 DSH ${profileName} profile: ${pkgFile}`)
  if (!skipBuild) ensureNativeBinary()

  const { backupDir, backupFile } = backupProfilePackageJson(home, profileName, pkgFile, 'install')
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  pkg.dependencies = { ...(pkg.dependencies || {}), 'dsh-srpgb-lite': 'link:' + PKG_ROOT.replace(/\\/g, '/') }
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = (Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [])
    .filter((b) => !LEGACY_UNSCOPED_VOICE_BUNDLES.has(b))
  pkg.dsh.profile.bundles = bundles
  const wanted = withVoice ? ['dsh-srpgb-lite', ...OFFICIAL_VOICE_BUNDLES] : ['dsh-srpgb-lite']
  for (const b of wanted) { if (!bundles.includes(b)) bundles.push(b) }
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  const { linkPath, resolvedPkg } = linkProfilePackage(profileDir, pkgFile)
  console.log(`✅ 已挂载 dsh-srpgb-lite -> ${pkgFile}\n   link: ${linkPath} -> ${resolvedPkg}\n   backup: ${backupFile}`)
  return { ok: true, profileName, pkgFile, linkPath, resolvedPkg, withVoice, backupDir, backupFile }
}

export function uninstallFromProfile(rawProfile = 'dsh-tui', { env = process.env, dshHome = '' } = {}) {
  const home = resolveDshHome(env, dshHome)
  const targets = rawProfile === 'all' ? ['dsh-tui', 'tui', 'acp', 'web', 'headless', 'desktop'] : [resolveProfileName(rawProfile, home)]
  const results = []
  for (const profileName of targets) {
    const profileDir = join(home, 'profiles', profileName)
    const pkgFile = join(profileDir, 'package.json')
    if (!existsSync(pkgFile)) continue
    const { backupDir, backupFile } = backupProfilePackageJson(home, profileName, pkgFile, 'uninstall')
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    if (pkg.dependencies) delete pkg.dependencies['dsh-srpgb-lite']
    if (Array.isArray(pkg?.dsh?.profile?.bundles)) pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== 'dsh-srpgb-lite')
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    const linkPath = join(profileDir, 'node_modules', 'dsh-srpgb-lite')
    const unlinked = removeLinkOnly(linkPath)
    console.log(`✅ 已从 ${pkgFile} 卸载 dsh-srpgb-lite (unlinked=${unlinked})\n   backup: ${backupFile}`)
    results.push({ profileName, pkgFile, linkPath, unlinked, backupDir, backupFile })
  }
  if (results.length === 0) throw new Error(`在 ${join(home, 'profiles')} 下未找到可卸载的目标 profile (${targets.join(', ')})`)
  return results
}

async function runDoctor({ env = process.env, dshHome = '' } = {}) {
  const effectiveEnv = dshHome ? { ...env, DSH_HOME: dshHome } : env
  const built = ensureNativeBinary()
  console.log('Node:', process.version, '| Platform:', process.platform, process.arch)
  console.log('Package root:', PKG_ROOT, '| Data root:', resolveDataRoot(effectiveEnv))
  console.log('Native helper:', built.exePath, `(compiled=${built.compiled}, sources=${built.sourceCount})`)
  const bridge = new NativeBridge()
  try {
    const ready = await bridge.ensureStarted()
    console.log('Win10 Offline OCR:', ready.nativeOcr ? 'AVAILABLE' : 'UNAVAILABLE', '| Default PTT:', ready.pttKey, '| Mics:', ready.micDevices)
    console.log('Win10 OneCore Voices:', (ready.nativeTtsVoices || []).join(', ') || '(none)')
  } finally {
    await bridge.dispose()
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.cmd === 'build-native') console.log('✅ 原生助手编译完成:', ensureNativeBinary({ force: true }))
  else if (opts.cmd === 'doctor') await runDoctor(opts)
  else if (opts.cmd === 'install-dsh') installToProfile(opts.target || 'dsh-tui', opts)
  else if (opts.cmd === 'uninstall-dsh') uninstallFromProfile(opts.target || 'dsh-tui', opts)
  else console.log(`dsh-srpgb-lite CLI\n用法:\n  node ./bin/dsh-srpgb-lite.js build-native\n  node ./bin/dsh-srpgb-lite.js doctor [--dsh-home <dir>]\n  node ./bin/dsh-srpgb-lite.js install-dsh [dsh-tui|<profile>] [--dsh-home <dir>] [--with-voice]\n  node ./bin/dsh-srpgb-lite.js uninstall-dsh [dsh-tui|all|<profile>] [--dsh-home <dir>]`)
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isDirectEntry) {
  try {
    await main()
  } catch (err) {
    console.error('❌ [dsh-srpgb-lite]', err?.message || String(err))
    process.exit(1)
  }
}
