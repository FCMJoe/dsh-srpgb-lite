/**
 * voice.js —— 纯 STT 语音转写（DSH 本地 SenseVoiceSmall INT8 / 云端 deepseek-asr）+ 零 LLM 本地确定性快捷口令解析器
 *
 * 方案 A 纯工具单脑原则：
 *   - 严禁内部或外部私调大模型语义分类接口；
 *   - 仅在本地零延迟解析确定性紧急控制/烧牌拍板口令，所有自然语言战术问答与操作指令原样交由 AgentBridge 送入 dsh-tui 主会话唯一大脑处理；
 *   - 严禁回退用户主目录，本地模型默认随 $DSH_HOME 解析。
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const RECORDABLE_PHASES = new Set(['ready', 'standby', 'waking'])
const SENSEVOICE_PKG = '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'
const CUSTOM_SENSEVOICE_PROVIDER_ID = 'sensevoice-custom'
const customSenseVoiceRegistry = new WeakMap()

const SKIP_BURN_RE = /(别烧|不烧|硬抗|硬扛|承受伤害|不要烧|跳过烧牌|skip\s*burn)/i
const APPROVE_BURN_RE = /(确认烧牌|同意烧牌|批准烧牌|就烧|烧吧|烧这张|approve\s*burn)/i
const STOP_SHORTCUT_RE = /^(急停|立刻停|马上停|彻底停|彻底停止|停手|别动了|停止代打|取消代打|stop|abort)[。！!., ]*$/i
const SUSPEND_SHORTCUT_RE = /^(挂起|暂停|暂停代打|我来操作|我自己来|等一下|suspend|pause)[。！!., ]*$/i
const RESUME_SHORTCUT_RE = /^(继续|继续代打|恢复代打|接着打|你来打|resume)[。！!., ]*$/i
const HIDE_PET_SHORTCUT_RE = /^(隐藏桌宠|关闭桌宠|关掉桌宠)[。！!., ]*$/i
const SHOW_PET_SHORTCUT_RE = /^(显示桌宠|打开桌宠|唤出桌宠)[。！!., ]*$/i

export function resolveDefaultSenseVoiceModelPath(config = {}, env = process.env) {
  if (config.senseVoiceModelPath && String(config.senseVoiceModelPath).trim()) {
    return String(config.senseVoiceModelPath).trim()
  }
  if (env?.DSH_SRPGB_SENSEVOICE_PATH && String(env.DSH_SRPGB_SENSEVOICE_PATH).trim()) {
    return String(env.DSH_SRPGB_SENSEVOICE_PATH).trim()
  }
  const dshHome = env?.DSH_HOME && String(env.DSH_HOME).trim()
  if (dshHome) {
    const primary = join(dshHome, 'models', 'sensevoice-onnx')
    if (existsSync(primary)) return primary
    const legacy = join(dshHome, 'models', 'sensevoice-small-int8')
    if (existsSync(legacy)) return legacy
    return primary
  }
  return ''
}

function normalizePathKey(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  const normalized = resolve(s).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function inspectHostSenseVoiceModelDirectory(stt, env = process.env) {
  try {
    const reg = stt?.providers?.get?.('sensevoice-local')
    const pCfg = reg?.provider?.preparation?.config ?? reg?.provider?.config ?? null
    if (pCfg && typeof pCfg === 'object') {
      const dataRoot = pCfg.dataRoot ? String(pCfg.dataRoot).trim() : ''
      const vadModelPath = pCfg.vadModelPath ? String(pCfg.vadModelPath).trim() : ''
      const precision = pCfg.precision === 'fp32' ? 'fp32' : (pCfg.precision === 'int8' ? 'int8' : '')
      if (pCfg.modelDirectory && String(pCfg.modelDirectory).trim()) {
        return { path: String(pCfg.modelDirectory).trim(), dataRoot, vadModelPath, precision, source: 'host-provider-config', locked: true }
      }
      if (dataRoot) {
        return { path: join(dataRoot, 'models', 'sensevoice-onnx'), dataRoot, vadModelPath, precision, source: 'host-provider-dataRoot', locked: true }
      }
    }
  } catch { /* ignore read-only host internals */ }
  const hostDefault = resolveDefaultSenseVoiceModelPath({}, env)
  const dataRoot = env?.DSH_HOME && String(env.DSH_HOME).trim() ? String(env.DSH_HOME).trim() : ''
  return { path: hostDefault, dataRoot, vadModelPath: '', precision: '', source: hostDefault ? 'dsh-home-default' : 'host-managed', locked: true }
}

function loadSenseVoicePluginModule(env = process.env) {
  const anchors = []
  const dshHome = env?.DSH_HOME && String(env.DSH_HOME).trim()
  if (dshHome) {
    const profilePkg = join(dshHome, 'profiles', 'dsh-tui', 'package.json')
    if (existsSync(profilePkg)) anchors.push(profilePkg)
  }
  if (process.argv?.[1] && existsSync(process.argv[1])) {
    anchors.push(process.argv[1])
  }
  anchors.push(import.meta.url)

  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      const mod = req(SENSEVOICE_PKG)
      if (mod && typeof mod.apply === 'function') return mod
    } catch { /* try next anchor */ }
  }
  return null
}

function getSttRegistryKey(ctx, stt) {
  if (!stt || typeof stt !== 'object') return null
  if (stt.providers && typeof stt.providers === 'object') return stt.providers
  if (ctx?.root && typeof ctx.root === 'object') return ctx.root
  return stt
}

function runCleanupsSyncFirst(cleanups) {
  const pending = []
  for (const d of cleanups.splice(0)) {
    try {
      const res = d()
      if (res && typeof res.then === 'function') pending.push(res)
    } catch { /* ignore */ }
  }
  return pending.length ? Promise.allSettled(pending) : Promise.resolve([])
}

function isProviderRegistered(stt, providerId) {
  try {
    if (stt?.providers && typeof stt.providers.has === 'function') {
      return stt.providers.has(providerId)
    }
    const list = typeof stt?.listProviders === 'function' ? stt.listProviders() : []
    return list.some((p) => p?.id === providerId)
  } catch {
    return false
  }
}

export async function disposeCustomSenseVoiceProvider(ctx) {
  const stt = getSpeechService(ctx)
  if (!stt) return false
  const registryKey = getSttRegistryKey(ctx, stt)
  const prev = registryKey ? customSenseVoiceRegistry.get(registryKey) : null
  if (!prev) return false
  customSenseVoiceRegistry.delete(registryKey)
  try { await prev.dispose?.() } catch { /* ignore */ }
  return true
}

function ensureCustomSenseVoiceProvider(ctx, stt, config = {}, env = process.env) {
  const registryKey = getSttRegistryKey(ctx, stt)
  const requestedPath = resolveDefaultSenseVoiceModelPath(config, env)
  const customConfigured = Boolean(config.senseVoiceModelPath && String(config.senseVoiceModelPath).trim())
  const hostModel = inspectHostSenseVoiceModelDirectory(stt, env)
  const hostPath = hostModel.path || ''
  const matchesHost = Boolean(hostPath && normalizePathKey(requestedPath) === normalizePathKey(hostPath))

  if (!customConfigured || matchesHost) {
    const prev = registryKey ? customSenseVoiceRegistry.get(registryKey) : null
    if (prev) {
      customSenseVoiceRegistry.delete(registryKey)
      try {
        const pending = prev.dispose?.()
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      } catch { /* ignore */ }
    }
    return {
      active: false,
      providerId: 'sensevoice-local',
      effectivePath: hostPath || requestedPath,
      customConfigured,
      customEffective: true,
      warning: '',
    }
  }

  const targetDir = resolve(requestedPath)
  const targetKey = normalizePathKey(targetDir)
  const existing = registryKey ? customSenseVoiceRegistry.get(registryKey) : null
  if (existing && normalizePathKey(existing.modelDirectory) === targetKey && isProviderRegistered(stt, existing.providerId)) {
    return {
      active: true,
      providerId: existing.providerId,
      effectivePath: existing.modelDirectory,
      customConfigured: true,
      customEffective: true,
      warning: '',
    }
  }

  if (existing) {
    customSenseVoiceRegistry.delete(registryKey)
    try {
      const pending = existing.dispose?.()
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch { /* ignore */ }
  }

  if (typeof stt.register === 'function') {
    const pluginMod = loadSenseVoicePluginModule(env)
    if (pluginMod) {
      const cleanups = []
      try {
        const dataRoot = resolve(hostModel.dataRoot || (env?.DSH_HOME && String(env.DSH_HOME).trim()) || dirname(targetDir))
        const rawCfg = {
          providerId: CUSTOM_SENSEVOICE_PROVIDER_ID,
          dataRoot,
          modelDirectory: targetDir,
          ...(hostModel.vadModelPath ? { vadModelPath: hostModel.vadModelPath } : {}),
          ...(hostModel.precision ? { precision: hostModel.precision } : {}),
        }
        const resolvedCfg = typeof pluginMod.Config === 'function' ? pluginMod.Config(rawCfg) : rawCfg
        const miniCtx = {
          speechToText: stt,
          subprocess: ctx?.get?.('subprocess') ?? ctx?.subprocess,
          logger: ctx?.logger ?? { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
          get(name) {
            if (name === 'speechToText') return stt
            if (name === 'subprocess') return this.subprocess
            return ctx?.get?.(name) ?? ctx?.[name]
          },
          effect(fn) {
            const d = fn()
            if (typeof d === 'function') cleanups.push(d)
            return d
          },
        }
        pluginMod.apply(miniCtx, resolvedCfg)
        if (isProviderRegistered(stt, CUSTOM_SENSEVOICE_PROVIDER_ID)) {
          if (registryKey) {
            customSenseVoiceRegistry.set(registryKey, {
              modelDirectory: targetDir,
              providerId: CUSTOM_SENSEVOICE_PROVIDER_ID,
              dispose: () => runCleanupsSyncFirst(cleanups),
            })
          }
          return {
            active: true,
            providerId: CUSTOM_SENSEVOICE_PROVIDER_ID,
            effectivePath: targetDir,
            customConfigured: true,
            customEffective: true,
            warning: '',
          }
        }
        runCleanupsSyncFirst(cleanups).catch(() => {})
      } catch {
        runCleanupsSyncFirst(cleanups).catch(() => {})
      }
    }
  }

  return {
    active: false,
    providerId: 'sensevoice-local',
    effectivePath: hostPath,
    customConfigured: true,
    customEffective: false,
    warning: `当前 DSH sensevoice-local provider 锁定由宿主配置管理 modelDirectory（实际生效路径：${hostPath || '宿主默认目录'}），插件配置 senseVoiceModelPath="${requestedPath}" 无法在运行期热覆盖，请在 DSH profile 中配置 SenseVoice modelDirectory。`,
  }
}

function buildPreparationOptions(config = {}) {
  const downloadSource = config.senseVoiceDownloadSource && String(config.senseVoiceDownloadSource).trim()
  return downloadSource ? { downloadSource } : undefined
}

export function buildScreenContextForVoice(capture, annotations = []) {
  if (!capture || typeof capture !== 'object') return ''
  const parts = []
  const fg = capture.foreground || {}
  if (fg.process || fg.title) {
    parts.push(`fg=${fg.process || '?'}${fg.title ? ` "${String(fg.title).slice(0, 48)}"` : ''}`)
  }
  if (Array.isArray(annotations) && annotations.length) {
    parts.push(`red_circles=[${annotations.map((a, i) => `#${i + 1}@${a.x},${a.y}`).join(', ')}]`)
  }
  const labels = []
  const seen = new Set()
  const pushLabel = (raw) => {
    const name = String(raw || '').trim().slice(0, 32)
    if (!name || name.length < 2) return
    const key = name.toLowerCase()
    if (seen.has(key) || labels.length >= 18) return
    seen.add(key)
    labels.push(name)
  }
  for (const o of (Array.isArray(capture.ocrLines) ? capture.ocrLines : [])) pushLabel(o?.text)
  for (const el of (Array.isArray(capture.elements) ? capture.elements : [])) pushLabel(el?.n)
  if (labels.length) parts.push(`visible_labels=[${labels.join(' | ')}]`)
  return parts.join(' ; ')
}

export function cleanTranscript(raw) {
  return String(raw ?? '')
    .replace(/<\|[^|>]+\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 零 LLM 本地确定性快捷口令解析：
 * - 命中紧急/挂起/续打/烧牌拍板口令时，返回对应控制意图；
 * - 其余所有自然语言战术对话/操作指令统一返回 `steer_main`，原样送入 dsh-tui 主会话处理。
 */
export function parseLocalVoiceShortcut({
  text,
  engineStatus = 'idle',
  pendingApproval = null,
}) {
  const cleaned = cleanTranscript(text)
  if (!cleaned) {
    return { intent: 'empty', text: '', reply: '', routeMode: 'local_empty' }
  }

  const awaiting = engineStatus === 'awaiting_approval' || Boolean(pendingApproval)

  if (STOP_SHORTCUT_RE.test(cleaned)) {
    return {
      intent: 'stop',
      text: cleaned,
      reply: '收到，已立刻急停松键！',
      routeMode: 'local_shortcut',
    }
  }

  if (awaiting) {
    if (SKIP_BURN_RE.test(cleaned)) {
      return {
        intent: 'skip_burn',
        text: cleaned,
        reply: '明白！不烧牌，咱们硬抗！',
        routeMode: 'local_burn_shortcut',
      }
    }
    if (APPROVE_BURN_RE.test(cleaned)) {
      return {
        intent: 'approve_burn',
        text: cleaned,
        reply: '明白，已批准烧牌抵伤！',
        routeMode: 'local_burn_shortcut',
      }
    }
  }

  if (SUSPEND_SHORTCUT_RE.test(cleaned)) {
    return {
      intent: 'suspend',
      text: cleaned,
      reply: '已挂起，交给你手动操作！',
      routeMode: 'local_shortcut',
    }
  }

  if (RESUME_SHORTCUT_RE.test(cleaned)) {
    return {
      intent: 'resume',
      text: cleaned,
      reply: '收到，立即重截盘面继续！',
      routeMode: 'local_shortcut',
    }
  }

  if (HIDE_PET_SHORTCUT_RE.test(cleaned)) {
    return {
      intent: 'hide_pet',
      text: cleaned,
      reply: '已隐藏桌宠（按 Ctrl+Alt+P 可随时唤回）',
      routeMode: 'local_shortcut',
    }
  }

  if (SHOW_PET_SHORTCUT_RE.test(cleaned)) {
    return {
      intent: 'show_pet',
      text: cleaned,
      reply: '已显示桌宠（右键开关控制面板）',
      routeMode: 'local_shortcut',
    }
  }

  if (cleaned.replace(/[。！!.,?？\s]/g, '').length <= 1) {
    return { intent: 'empty', text: '', reply: '', routeMode: 'local_noise_ignore' }
  }

  return {
    intent: 'steer_main',
    text: cleaned,
    reply: `收到：「${cleaned.slice(0, 20)}」`,
    routeMode: 'main_session_steer',
  }
}

export function getSpeechService(ctx) {
  try {
    return ctx?.get?.('speechToText') ?? ctx?.speechToText ?? null
  } catch {
    return null
  }
}

export function getTtsService(ctx) {
  try {
    return ctx?.get?.('textToSpeech') ?? ctx?.textToSpeech ?? null
  } catch {
    return null
  }
}

export function getVoiceStatus(ctx, config = {}, env = process.env) {
  const stt = getSpeechService(ctx)
  const sttProvider = config.sttProvider === 'deepseek-asr' ? 'deepseek-asr' : 'sensevoice-local'
  const senseVoiceModelPath = resolveDefaultSenseVoiceModelPath(config, env)
  const customModelPathConfigured = Boolean(config.senseVoiceModelPath && String(config.senseVoiceModelPath).trim())
  const customUrl = String(config.voiceAsrUrl || '').trim()

  if (!stt) {
    return {
      available: Boolean(customUrl || sttProvider === 'deepseek-asr'),
      dshSpeechMounted: false,
      preferredProvider: sttProvider,
      senseVoiceProviderId: 'sensevoice-local',
      senseVoiceModelPath,
      effectiveSenseVoiceModelPath: senseVoiceModelPath,
      customModelPathConfigured,
      customModelPathEffective: !customModelPathConfigured,
      senseVoicePathWarning: '',
      senseVoicePhase: 'not_mounted',
      senseVoiceReady: false,
      providers: [],
      customAsrUrl: customUrl,
    }
  }

  const custom = ensureCustomSenseVoiceProvider(ctx, stt, config, env)
  const activeSvProviderId = custom.providerId

  let snap = null
  try { snap = typeof stt.snapshot === 'function' ? stt.snapshot() : null } catch { /* ignore */ }
  let providers = []
  try { providers = typeof stt.listProviders === 'function' ? stt.listProviders() : [] } catch { /* ignore */ }

  const readPhase = (sp, fallback = 'unknown') => sp?.preparation?.phase || sp?.phase || fallback
  const svState = snap?.providers?.find?.((p) => p.id === activeSvProviderId)
    || snap?.providers?.find?.((p) => p.id === 'sensevoice-local')
    || null
  const svInfo = providers.find((p) => p.id === activeSvProviderId)
    || providers.find((p) => p.id === 'sensevoice-local')
    || null
  const phase = svState ? readPhase(svState, 'unprepared') : (svInfo ? 'unprepared' : 'not_registered')
  const senseVoiceReady = RECORDABLE_PHASES.has(phase)

  const mappedProviders = providers.map((p) => {
    const sp = snap?.providers?.find?.((x) => x.id === p.id)
    return { id: p.id, name: p.name, languages: p.languages, phase: readPhase(sp, 'unknown') }
  })

  return {
    available: Boolean(svInfo || providers.length || customUrl),
    dshSpeechMounted: true,
    preferredProvider: sttProvider,
    senseVoiceProviderId: activeSvProviderId,
    senseVoiceModelPath,
    effectiveSenseVoiceModelPath: custom.effectivePath,
    customModelPathConfigured: custom.customConfigured,
    customModelPathEffective: custom.customEffective,
    senseVoicePathWarning: custom.warning,
    senseVoicePhase: phase,
    senseVoiceReady,
    providers: mappedProviders,
    customAsrUrl: customUrl,
  }
}

export function prepareLocalSenseVoice(ctx, config = {}, env = process.env) {
  const stt = getSpeechService(ctx)
  if (!stt || typeof stt.prepare !== 'function') {
    return { ok: false, error: '当前 DSH 未挂载 speechToText 服务' }
  }
  try {
    const custom = ensureCustomSenseVoiceProvider(ctx, stt, config, env)
    const prepOptions = buildPreparationOptions(config)
    if (prepOptions) stt.prepare(custom.providerId, prepOptions)
    else stt.prepare(custom.providerId)
    const status = getVoiceStatus(ctx, config, env)
    return {
      ok: true,
      providerId: custom.providerId,
      modelPath: status.effectiveSenseVoiceModelPath || status.senseVoiceModelPath,
      requestedModelPath: status.senseVoiceModelPath,
      customModelPathEffective: status.customModelPathEffective,
      warning: status.senseVoicePathWarning,
      status,
    }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

export async function transcribeWav({ ctx, wavBytes, language = 'auto', config = {}, env = process.env, signal, fetchImpl = fetch }) {
  const bytes = wavBytes instanceof Uint8Array ? wavBytes : new Uint8Array(wavBytes)
  if (!bytes || bytes.byteLength < 64) {
    throw new Error('音频数据过短，无法转写')
  }

  const t0 = performance.now()
  const targetStt = config.sttProvider === 'deepseek-asr' ? 'deepseek-asr' : 'sensevoice-local'
  const modelPath = resolveDefaultSenseVoiceModelPath(config, env)
  const customUrl = String(config.voiceAsrUrl || '').trim()
  const stt = getSpeechService(ctx)

  if (stt && typeof stt.resolve === 'function' && typeof stt.transcribe === 'function') {
    const status = getVoiceStatus(ctx, config, env)
    let providerId = targetStt === 'sensevoice-local' ? (status.senseVoiceProviderId || 'sensevoice-local') : targetStt
    if (targetStt === 'deepseek-asr') {
      const cloudMatch = status.providers.find((p) => /deepseek|cloud|remote/i.test(p.id))
      if (cloudMatch) providerId = cloudMatch.id
    } else if (!status.senseVoiceReady) {
      if (typeof stt.prepare === 'function') {
        try {
          const prepOptions = buildPreparationOptions(config)
          if (prepOptions) stt.prepare(providerId, prepOptions)
          else stt.prepare(providerId)
        } catch { /* ignore */ }
      }
      if (!customUrl) {
        const effPath = status.effectiveSenseVoiceModelPath || modelPath || '未设置'
        const warnSuffix = status.senseVoicePathWarning ? `；${status.senseVoicePathWarning}` : ''
        throw new Error(`本地 SenseVoiceSmall 尚未就绪（状态：${status.senseVoicePhase}，实际路径：${effPath}${warnSuffix}），已触发准备`)
      }
      providerId = ''
    }

    if (providerId) {
      const spec = stt.resolve({
        audio: bytes,
        language: language || 'auto',
        providerId,
      })
      const ac = signal || new AbortController().signal
      const res = await stt.transcribe(spec, ac)
      const rawText = typeof res === 'string' ? res : String(res?.text ?? '')
      return {
        text: cleanTranscript(rawText),
        provider: spec?.provider?.info?.id || providerId,
        modelPath: targetStt === 'sensevoice-local' ? (status.effectiveSenseVoiceModelPath || modelPath) : null,
        ...(targetStt === 'sensevoice-local' && status.senseVoicePathWarning ? { modelPathWarning: status.senseVoicePathWarning } : {}),
        sttMs: +(performance.now() - t0).toFixed(1),
      }
    }
  }

  if (customUrl) {
    const isOpenAiForm = /\/audio\/transcriptions/i.test(customUrl)
    let resp
    if (isOpenAiForm) {
      const form = new FormData()
      form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'utterance.wav')
      form.append('model', targetStt === 'deepseek-asr' ? 'deepseek-asr' : 'sensevoice-small')
      if (language && language !== 'auto') form.append('language', language)
      resp = await fetchImpl(customUrl, { method: 'POST', body: form, signal })
    } else {
      resp = await fetchImpl(customUrl, {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: Buffer.from(bytes),
        signal,
      })
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(`ASR HTTP ${resp.status}: ${errText.slice(0, 160)}`)
    }
    const json = await resp.json()
    return {
      text: cleanTranscript(json?.text ?? json?.transcript ?? ''),
      provider: targetStt,
      sttMs: +(performance.now() - t0).toFixed(1),
    }
  }

  throw new Error(`所选语音识别引擎 (${targetStt}) 尚未就绪：请在 dsh-tui 中启用官方 @deepseek-ai/dsh-experimental-voice-input-bundle（或运行 install-dsh dsh-tui --with-voice）以挂载 speechToText 服务`)
}
