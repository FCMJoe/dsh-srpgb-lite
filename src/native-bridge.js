/**
 * native-bridge.js —— Windows 10 常驻原生战棋助手多文件自动联编（csc.exe + WinRT OCR/OneCore）与 NDJSON RPC 桥
 *
 * 特性：
 *   - 零外部安装：借系统自带 .NET 4.x csc.exe + System32\WinMetadata\*.winmd 一次性联编 `native/*.cs`
 *   - 按排序后的全部 `native/*.cs` 计算组合 SHA256，编译产物落 `native/bin/SrpgbNative-<sha12>.exe`（已被 .gitignore 排除）
 *   - 传入 `--parent-pid <process.pid>` 激活内核级 SYNCHRONIZE 父进程存活守护 + Job Object + stdin EOF 双重陪葬
 *   - 默认 PTT 绑定 `CapsLock`，支持 `set_ptt_key` / `set_voice_state` / `set_pet_state` 及桌宠改键事件透传
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = join(MODULE_DIR, '..')
export const NATIVE_SRC_DIR = join(PKG_ROOT, 'native')
export const NATIVE_SRC_WIN = NATIVE_SRC_DIR
export const NATIVE_BIN_DIR = join(PKG_ROOT, 'native', 'bin')
export const DEFAULT_PTT_KEY = 'CapsLock'

// 与 native/PttKeyMapper.cs 完全对齐的 PTT 单键、修饰键组合键与纯多修饰键映射表（大小写不敏感）
const PTT_TRIGGER_ALIAS_MAP = (() => {
  const map = new Map()
  const add = (canonical, aliases = []) => {
    map.set(canonical.toLowerCase(), canonical)
    for (const alias of aliases) map.set(alias.toLowerCase(), canonical)
  }
  add('CapsLock', ['Capital', 'Caps'])
  add('Space', ['Spacebar'])
  add('Tab')
  add('Oemtilde', ['`', 'Backquote', 'Tilde', 'Grave'])
  for (let i = 1; i <= 12; i++) add(`F${i}`)
  for (let code = 65; code <= 90; code++) add(String.fromCharCode(code))
  for (let d = 0; d <= 9; d++) add(String(d), [`D${d}`])
  add('MouseX1', ['XButton1', 'X1', 'Mouse4'])
  add('MouseX2', ['XButton2', 'X2', 'Mouse5'])
  return map
})()

const PTT_MOD_ALIAS_MAP = (() => {
  const map = new Map()
  const add = (group, comboCanonical, singleCanonical, aliases) => {
    const info = { group, comboCanonical, singleCanonical }
    for (const alias of aliases) map.set(alias.toLowerCase(), info)
  }
  add(0, 'Ctrl', 'LeftCtrl', ['Ctrl', 'Control'])
  add(0, 'LeftCtrl', 'LeftCtrl', ['LeftCtrl', 'LCtrl', 'LControl'])
  add(0, 'RightCtrl', 'RightCtrl', ['RightCtrl', 'RCtrl', 'RControl'])
  add(1, 'Alt', 'LeftAlt', ['Alt', 'Menu'])
  add(1, 'LeftAlt', 'LeftAlt', ['LeftAlt', 'LAlt', 'LMenu'])
  add(1, 'RightAlt', 'RightAlt', ['RightAlt', 'RAlt', 'RMenu'])
  add(2, 'Shift', 'LeftShift', ['Shift'])
  add(2, 'LeftShift', 'LeftShift', ['LeftShift', 'LShift'])
  add(2, 'RightShift', 'RightShift', ['RightShift', 'RShift'])
  return map
})()

function getReservedPttConflict(hasCtrl, hasAlt, hasShift, triggerCanonical) {
  const trig = String(triggerCanonical || '').toUpperCase()
  if (hasCtrl && hasAlt && !hasShift && trig === 'A') {
    return 'Ctrl+Alt+A 为全局挂起/恢复续打保留热键，不能绑定为按住说话键'
  }
  if (hasCtrl && hasAlt && !hasShift && trig === 'P') {
    return 'Ctrl+Alt+P 为全局隐藏/唤回桌宠保留热键，不能绑定为按住说话键'
  }
  if (hasCtrl && !hasAlt && hasShift && trig === 'SPACE') {
    return 'Ctrl+Shift+Space 为代打紧急中断保留热键，不能绑定为按住说话键'
  }
  if (!hasCtrl && hasAlt && !hasShift && trig === 'TAB') {
    return 'Alt+Tab 为系统切窗热键，不能绑定为按住说话键'
  }
  if (!hasCtrl && hasAlt && !hasShift && trig === 'F4') {
    return 'Alt+F4 为系统关闭窗口热键，不能绑定为按住说话键'
  }
  if (hasCtrl && hasAlt && !hasShift && trig === 'DELETE') {
    return 'Ctrl+Alt+Delete 为系统保留热键，不能绑定为按住说话键'
  }
  return ''
}

export function normalizePttKey(rawKey) {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: `无效的 PTT 按键名（必须为非空字符串）: ${String(rawKey)}` }
  }
  const trimmed = rawKey.trim()
  if (!trimmed) {
    return { ok: false, error: '无效的 PTT 按键名：不能为空白字符串' }
  }
  const rawParts = trimmed.split('+')
  if (rawParts.length > 4) {
    return { ok: false, error: `无效的 PTT 组合键 "${trimmed}"：最多支持 4 个按键组合` }
  }

  const isSingleToken = rawParts.length === 1
  const mods = [null, null, null] // [Ctrl, Alt, Shift]
  let trigger = null

  for (const seg of rawParts) {
    const part = seg.trim()
    if (!part) {
      return { ok: false, error: `无效的 PTT 组合键语法 "${trimmed}"：不能包含空键段` }
    }
    const lower = part.toLowerCase()
    if (lower === 'esc' || lower === 'escape') {
      return { ok: false, error: 'Esc 为系统取消与紧急中断保留键，不能绑定为按住说话键' }
    }
    const modInfo = PTT_MOD_ALIAS_MAP.get(lower)
    if (modInfo) {
      if (mods[modInfo.group]) {
        return { ok: false, error: `无效的 PTT 组合键 "${trimmed}"：修饰键组重复，不能同时包含多个 Ctrl/Alt/Shift` }
      }
      mods[modInfo.group] = isSingleToken ? modInfo.singleCanonical : modInfo.comboCanonical
      continue
    }
    if (lower === 'delete' || lower === 'del') {
      if (trigger) {
        return { ok: false, error: `无效的 PTT 组合键 "${trimmed}"：组合键最多只能包含 1 个非修饰触发键` }
      }
      trigger = 'Delete'
      continue
    }
    const trigCanonical = PTT_TRIGGER_ALIAS_MAP.get(lower)
    if (trigCanonical) {
      if (trigger) {
        return { ok: false, error: `无效的 PTT 组合键 "${trimmed}"：组合键最多只能包含 1 个非修饰触发键` }
      }
      trigger = trigCanonical
      continue
    }
    return {
      ok: false,
      error: `不支持的 PTT 按键名 "${part}"（支持单键、修饰组合键如 Ctrl+Space/Ctrl+MouseX1 及纯多修饰键如 Ctrl+Alt）`,
    }
  }

  const conflict = getReservedPttConflict(Boolean(mods[0]), Boolean(mods[1]), Boolean(mods[2]), trigger)
  if (conflict) {
    return { ok: false, error: conflict }
  }
  if (trigger === 'Delete') {
    return { ok: false, error: '不支持绑定 Delete 作为按住说话键' }
  }

  const ordered = []
  if (mods[0]) ordered.push(mods[0])
  if (mods[1]) ordered.push(mods[1])
  if (mods[2]) ordered.push(mods[2])
  if (trigger) ordered.push(trigger)
  if (ordered.length === 0) {
    return { ok: false, error: `无效的 PTT 按键名: "${trimmed}"` }
  }
  return { ok: true, key: ordered.join('+') }
}

const WINDIR = process.env.WINDIR || 'C:\\Windows'
const FX_DIR = join(WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const WINMD_DIR = join(WINDIR, 'System32', 'WinMetadata')
const CSC_PATH = join(FX_DIR, 'csc.exe')

export function listNativeSources(srcDirOrFile = NATIVE_SRC_DIR) {
  if (!existsSync(srcDirOrFile)) return []
  const st = statSync(srcDirOrFile)
  if (st.isFile()) return [srcDirOrFile]
  const files = readdirSync(srcDirOrFile)
    .filter((f) => /\.cs$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'))
    .map((f) => join(srcDirOrFile, f))
  return files
}

export function sourceSha256(srcDirOrFile = NATIVE_SRC_DIR) {
  const files = listNativeSources(srcDirOrFile)
  if (files.length === 0) {
    throw new Error(`找不到原生 C# 源码文件: ${srcDirOrFile}`)
  }
  const hasher = createHash('sha256')
  for (const filePath of files) {
    hasher.update(basename(filePath), 'utf8')
    hasher.update('\0')
    hasher.update(readFileSync(filePath))
    hasher.update('\0')
  }
  return hasher.digest('hex')
}

export function resolveNativePlatformSpec(platform = process.platform, { srcPath = '', srcDir = '', exePath = '' } = {}) {
  if (platform === 'win32') {
    const resolvedSrc = srcPath || srcDir || NATIVE_SRC_DIR
    const srcFiles = listNativeSources(resolvedSrc)
    return {
      platform: 'win32',
      srcPath: resolvedSrc,
      srcDir: resolvedSrc,
      srcFiles,
      compiler: CSC_PATH,
      prefix: 'SrpgbNative',
      ext: '.exe',
      supportsNativePet: true,
      exePath,
    }
  }
  throw new Error(`dsh-srpgb-lite 原生战棋助手仅面向 Windows 10/11 单机环境 (当前平台: ${platform})`)
}

export function ensureNativeBinary({ force = false, srcPath = '', srcDir = '', exePath = '', platform = process.platform } = {}) {
  const spec = resolveNativePlatformSpec(platform, { srcPath, srcDir, exePath })
  if (!spec.srcFiles.length) {
    throw new Error(`找不到原生源码: ${spec.srcDir}`)
  }

  const hash = sourceSha256(spec.srcDir)
  const targetExe = spec.exePath || join(NATIVE_BIN_DIR, `${spec.prefix}-${hash.slice(0, 12)}${spec.ext}`)
  const hashFile = targetExe.replace(/\.exe$/i, '.sha256')

  if (!force && existsSync(targetExe) && existsSync(hashFile)) {
    const prev = readFileSync(hashFile, 'utf8').trim()
    if (prev === hash) {
      return { exePath: targetExe, compiled: false, hash, platform: spec.platform, sourceCount: spec.srcFiles.length }
    }
  }

  mkdirSync(dirname(targetExe), { recursive: true })
  const tmpExe = `${targetExe}.tmp.${process.pid}.${Date.now()}`

  if (!existsSync(CSC_PATH)) {
    throw new Error(`找不到系统 .NET 编译器: ${CSC_PATH}`)
  }

  const args = [
    '/nologo',
    '/optimize+',
    '/target:exe',
    `/out:${tmpExe}`,
    '/reference:System.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Web.Extensions.dll',
    `/reference:${join(FX_DIR, 'System.Runtime.dll')}`,
    `/reference:${join(FX_DIR, 'System.Threading.Tasks.dll')}`,
    `/reference:${join(FX_DIR, 'System.Runtime.WindowsRuntime.dll')}`,
    `/reference:${join(FX_DIR, 'System.Runtime.InteropServices.WindowsRuntime.dll')}`,
    `/reference:${join(FX_DIR, 'WPF', 'UIAutomationClient.dll')}`,
    `/reference:${join(FX_DIR, 'WPF', 'UIAutomationTypes.dll')}`,
    `/reference:${join(FX_DIR, 'WPF', 'WindowsBase.dll')}`,
    `/reference:${join(WINMD_DIR, 'Windows.Foundation.winmd')}`,
    `/reference:${join(WINMD_DIR, 'Windows.Globalization.winmd')}`,
    `/reference:${join(WINMD_DIR, 'Windows.Graphics.winmd')}`,
    `/reference:${join(WINMD_DIR, 'Windows.Media.winmd')}`,
    `/reference:${join(WINMD_DIR, 'Windows.Storage.winmd')}`,
    ...spec.srcFiles,
  ]

  const res = spawnSync(CSC_PATH, args, { encoding: 'utf8', windowsHide: true })
  if (res.status !== 0) {
    try { unlinkSync(tmpExe) } catch { /* ignore */ }
    throw new Error(`编译 SrpgbNative.exe 失败 (exit=${res.status}):\n${res.stdout}\n${res.stderr}`)
  }

  try {
    renameSync(tmpExe, targetExe)
  } catch (err) {
    try { unlinkSync(tmpExe) } catch { /* ignore */ }
    if (!existsSync(targetExe)) throw err
  }
  try { writeFileSync(hashFile, hash + '\n', 'utf8') } catch { /* parallel writer */ }

  try {
    const keepName = targetExe.split(/[\\/]/).pop()
    const keepHash = hashFile.split(/[\\/]/).pop()
    const cleanupRe = /^SrpgbNative(-[a-f0-9]+)?\.(exe|sha256)$/i
    for (const f of readdirSync(dirname(targetExe))) {
      if (f === keepName || f === keepHash) continue
      if (cleanupRe.test(f)) {
        try { unlinkSync(join(dirname(targetExe), f)) } catch { /* in use */ }
      }
    }
  } catch { /* ignore */ }

  return { exePath: targetExe, compiled: true, hash, platform: spec.platform, sourceCount: spec.srcFiles.length }
}

export class NativeBridge extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.platform = opts.platform || process.platform
    this.supportsNativePet = typeof opts.supportsNativePet === 'boolean'
      ? opts.supportsNativePet
      : (this.platform === 'win32')
    this.exePath = opts.exePath || ''
    this.srcPath = opts.srcPath || opts.srcDir || NATIVE_SRC_DIR
    this.parentPid = opts.parentPid ?? process.pid
    this.pttKey = opts.pttKey || DEFAULT_PTT_KEY
    this.log = opts.log || (() => {})
    this.proc = null
    this.readyPromise = null
    this.reqSeq = 1
    this.pending = new Map()
    this.buffer = ''
    this.readyInfo = null
    this.disposed = false
    this._onProcessExit = () => {
      if (this.proc && !this.proc.killed) {
        try { this.proc.kill() } catch { /* ignore */ }
      }
    }
  }

  _handleIncomingMessage(msg, onReady) {
    if (msg.event === 'ready') {
      this.readyInfo = msg
      if (typeof msg.nativePet === 'boolean') this.supportsNativePet = msg.nativePet
      if (typeof msg.pttKey === 'string' && msg.pttKey) this.pttKey = msg.pttKey
      onReady(msg)
      this.emit('ready', msg)
      return
    }

    if (msg.event && !msg.id) {
      if (msg.event === 'pet_action' && msg.action === 'set_ptt_key' && typeof msg.pttKey === 'string' && msg.pttKey) {
        this.pttKey = msg.pttKey
        this.emit('set_ptt_key', msg)
      } else if (msg.event === 'ptt_capture_changed' && typeof msg.pttKey === 'string' && msg.pttKey) {
        this.pttKey = msg.pttKey
      }
      this.emit(msg.event, msg)
      return
    }

    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (typeof msg.pttKey === 'string' && msg.pttKey) this.pttKey = msg.pttKey
      p.resolve(msg)
    }
  }

  async ensureStarted() {
    if (this.disposed) throw new Error('NativeBridge 已销毁')
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise
    }

    const built = ensureNativeBinary({ srcPath: this.srcPath, exePath: this.exePath, platform: this.platform })
    const resolvedExe = built.exePath

    this.readyPromise = new Promise((resolve, reject) => {
      const spawnArgs = this.parentPid > 0 ? ['--parent-pid', String(this.parentPid)] : []
      const child = spawn(resolvedExe, spawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.proc = child
      this.buffer = ''
      process.on('exit', this._onProcessExit)

      let settled = false
      const bootTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error('SrpgbNative 启动超时 (6000ms)'))
        }
      }, 6000)

      const settleReady = (info) => {
        if (!settled) {
          settled = true
          clearTimeout(bootTimer)
          resolve(info)
        }
      }

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        this.buffer += chunk
        let idx
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, idx).trim()
          this.buffer = this.buffer.slice(idx + 1)
          if (!line) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            this.log(`原生输出解析失败: ${line.slice(0, 120)}`)
            continue
          }
          this._handleIncomingMessage(msg, settleReady)
        }
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (d) => {
        const s = d.trim()
        if (s) this.log(`[native stderr] ${s.slice(0, 200)}`)
      })

      child.on('exit', (code, sig) => {
        process.off('exit', this._onProcessExit)
        this.proc = null
        this.readyPromise = null
        if (!settled) {
          settled = true
          clearTimeout(bootTimer)
          reject(new Error(`SrpgbNative 异常退出 (code=${code}, sig=${sig})`))
        }
        for (const [id, p] of this.pending.entries()) {
          clearTimeout(p.timer)
          p.reject(new Error(`SrpgbNative 已退出 (req=${id})`))
        }
        this.pending.clear()
        this.emit('exit', { code, sig })
      })

      child.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(bootTimer)
          reject(err)
        }
      })
    })

    return this.readyPromise
  }

  async send(cmd, payload = {}, timeoutMs = 6000) {
    await this.ensureStarted()
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('SrpgbNative stdin 不可写')
    }
    const id = this.reqSeq++
    const line = JSON.stringify({ ...payload, id, cmd }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`SrpgbNative 命令超时: ${cmd} (${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.proc.stdin.write(line, 'utf8')
    })
  }

  ping() { return this.send('ping', {}, 2000) }
  status() { return this.send('status', {}, 2000) }
  armGuard({ mouseThresholdPx = 150, graceMs = 600, mousePreempt = false, hoverMs = 70, steadyWaitGate = true } = {}) {
    return this.send('arm_guard', { mouseThresholdPx, graceMs, mousePreempt, hoverMs, steadyWaitGate }, 2000)
  }
  disarmGuard({ endSession = false } = {}) { return this.send('disarm_guard', { endSession }, 2000) }
  setSessionState({ active = false, mousePreempt = false, hoverMs = 70, steadyWaitGate = true } = {}) {
    return this.send('session_state', { active, mousePreempt, hoverMs, steadyWaitGate }, 2000)
  }
  releaseInputs() { return this.send('release_inputs', {}, 2000) }
  capture({ maxWidth = 1280, quality = 68, includeUia = true, includeOcr = true, forceOcr = false, includeZoom = false, includeGrid = false, includeSom = true, uiaMaxNodes = 48, uiaBudgetMs = 55 } = {}) {
    return this.send('capture', { maxWidth, quality, includeUia, includeOcr, forceOcr, includeZoom, includeGrid, includeSom, uiaMaxNodes, uiaBudgetMs }, 6000)
  }
  ocr(payload = {}) { return this.send('ocr', payload, 5000) }
  crop({ x = 500, y = 500, size = 512, quality = 84, resizeTo = 0 } = {}) { return this.send('crop', { x, y, size, quality, resizeTo }, 3000) }
  fastHash({ commit = false } = {}) { return this.send('hash', { commit }, 2500) }
  act(actionPayload, timeoutMs = 6000) { return this.send('act', actionPayload, timeoutMs) }
  petUpdate(payload) { return this.send('pet_update', payload, 2500) }
  setPetState(payload) { return this.send('set_pet_state', payload, 2500) }
  petHide() { return this.send('pet_hide', {}, 2000) }
  overlayDraw(payload = {}) { return this.send('overlay_draw', payload, 3000) }
  overlayAnnotate(payload = {}) { return this.send('overlay_annotate', payload, 2500) }
  overlayClear(layer = 'all') { return this.send('overlay_clear', { layer }, 2000) }
  overlayStatus() { return this.send('overlay_status', {}, 2500) }
  overlayProbe(payload = {}) { return this.send('overlay_probe', payload, 3000) }
  micConfig({ mode = 'off', pttKey, pttVk } = {}) {
    const payload = { mode }
    if (pttKey !== undefined) payload.pttKey = pttKey
    else if (pttVk !== undefined) payload.pttVk = pttVk
    else payload.pttKey = this.pttKey || DEFAULT_PTT_KEY
    return this.send('mic_config', payload, 3000)
  }
  setPttKey(pttKey, { capturing } = {}) {
    const payload = {}
    if (pttKey !== undefined) payload.pttKey = pttKey
    if (capturing !== undefined) payload.capturingPttKey = Boolean(capturing)
    return this.send('set_ptt_key', payload, 2500)
  }
  setVoiceState(payload = {}) { return this.send('set_voice_state', payload, 3000) }
  micStatus() { return this.send('mic_status', {}, 2000) }
  ttsVoices() { return this.send('tts_voices', {}, 3000) }
  ttsSpeak({ text = '', voice = 'Huihui', dryRun = false } = {}) { return this.send('tts_speak', { text, voice, dryRun }, 6000) }
  ttsPlayWav({ wavBase64 = '', voice = 'cloud', dryRun = false } = {}) { return this.send('tts_play_wav', { wavBase64, voice, dryRun }, 6000) }
  ttsStop() { return this.send('tts_stop', {}, 2000) }

  async dispose() {
    this.disposed = true
    process.off('exit', this._onProcessExit)
    if (this.proc && !this.proc.killed) {
      const child = this.proc
      try {
        child.stdin.write(JSON.stringify({ id: this.reqSeq++, cmd: 'shutdown' }) + '\n')
      } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill() } catch { /* ignore */ }
          resolve()
        }, 250)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    this.proc = null
    this.readyPromise = null
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('NativeBridge disposed'))
    }
    this.pending.clear()
  }
}
