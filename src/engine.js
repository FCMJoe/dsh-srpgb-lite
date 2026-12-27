/**
 * engine.js —— dsh-srpgb-lite 方案 A 纯工具单脑核心协调引擎
 *
 * 架构边界：
 *   - 零独立旁路大模型：不包含任何内部/外部 LLM 推理循环或密钥；
 *   - 委托 action-runner.js 执行采屏、2D 稳态等待与动作批处理；
 *   - 通过 AgentBridge 直连 ctx.agents / exec.agent 实现语音与红圈唤醒（steer）及 Ctrl+Alt+A / Esc <1s 中断（cancel）。
 */

import { EventEmitter } from 'node:events'
import { NativeBridge, DEFAULT_PTT_KEY, normalizePttKey } from './native-bridge.js'
import { AgentBridge } from './agent-bridge.js'
import { buildDesktopPetPayload } from './pet-hud-state.js'
import { buildRiskSignature } from './safety.js'
import { observeFrame, waitSteadyFrame, executeActionBatch } from './action-runner.js'
import {
  parseLocalVoiceShortcut,
  prepareLocalSenseVoice,
  buildScreenContextForVoice,
} from './voice.js'
import {
  NativeVoiceRuntime,
  MIC_MODES,
  STT_PROVIDERS,
  TTS_VOICES,
  normalizeMicMode,
  normalizeSttProvider,
  normalizeTtsVoice,
  nextInCycle,
} from './voice-runtime.js'

export const PERSIST_CONFIG_KEYS = [
  'micMode',
  'pttKey',
  'sttProvider',
  'senseVoiceModelPath',
  'ttsMuted',
  'ttsVoice',
  'hoverDelayMs',
  'mousePreempt',
  'petEnabled',
  'showPetOnBoot',
  'autoBootNative',
  'steadyBottomY',
  'burnGuardEnabled',
  'steadyGate',
  'safetyBrake',
  'maxWidth',
  'jpegQuality',
  'includeOcr',
  'includeUia',
  'voiceLanguage',
  'voiceVadThreshold',
]

export const DEFAULT_CONFIG = {
  micMode: 'off',
  pttKey: DEFAULT_PTT_KEY,
  sttProvider: 'sensevoice-local',
  senseVoiceModelPath: '',
  ttsMuted: false,
  ttsVoice: 'Huihui',
  hoverDelayMs: 70,
  mousePreempt: false,
  petEnabled: true,
  showPetOnBoot: true,
  autoBootNative: true,
  steadyBottomY: 780,
  burnGuardEnabled: true,
  steadyGate: true,
  steadyPollIntervalMs: 140,
  maxAnimationWaitMs: 32000,
  boardSteadyThreshold: 2,
  ui2dSteadyThreshold: 1,
  requiredSteadyPolls: 2,
  postActionSettleMs: 90,
  safetyBrake: true,
  maxWidth: 1280,
  jpegQuality: 68,
  includeOcr: true,
  includeUia: true,
  voiceLanguage: 'auto',
  voiceVadThreshold: 0.028,
  mousePreemptPx: 150,
  maxStaleMs: 5000,
  maxActionsPerBatch: 16,
}

export function sanitizePersistConfig(cfg = {}) {
  const out = {}
  for (const key of PERSIST_CONFIG_KEYS) {
    if (key in cfg && cfg[key] !== undefined) {
      out[key] = cfg[key]
    }
  }
  return out
}

export class SrpgbEngine extends EventEmitter {
  constructor(ctx, opts = {}) {
    super()
    this.ctx = ctx
    this.log = opts.log || (() => {})
    this.onConfigChange = opts.onConfigChange || null
    this.onSessionSync = opts.onSessionSync || null
    this.config = this._normalizeConfig(opts.config || {})
    this.native = opts.native || new NativeBridge({ pttKey: this.config.pttKey, log: this.log })
    this.agentBridge = opts.agentBridge || new AgentBridge(ctx, { log: this.log })
    this.transcribeImpl = opts.transcribeImpl || null

    this.sessionFeed = []
    this._resolvedBurnDecisions = new Map()
    this._lastCap = null
    this._batchAbort = null
    this._midBatchInterrupt = null
    this._userAnnotations = []
    this._annotateInteractive = false
    this._capturingPttKey = false
    this._nativePetShown = false
    this._petHoldUntil = 0
    this._petHoldTimer = null
    this._petLastKey = ''

    this.state = {
      status: 'idle',
      summary: '',
      preemptReason: '',
      pendingApproval: null,
      lastPetReply: '',
      totalActions: 0,
      lastBatchMs: 0,
    }

    this._petUi = {
      awake: Boolean(this.config.petEnabled && this.config.showPetOnBoot),
      listening: this.config.micMode !== 'off',
      speaking: false,
      transcribing: false,
      rms: 0,
      rmsPct: 0,
      threshold: this.config.voiceVadThreshold,
      lastText: '',
      lastReply: '',
      lastSttMs: 0,
      lastError: '',
    }

    this._bindNativeEvents()

    this.voiceRuntime = new NativeVoiceRuntime({
      ctx: this.ctx,
      native: this.native,
      getConfig: () => this.config,
      transcribeImpl: this.transcribeImpl,
      log: this.log,
      onUiState: (patch) => {
        const clean = {}
        for (const [k, v] of Object.entries(patch || {})) {
          if (v !== undefined) clean[k] = v
        }
        this.updatePetUi(clean)
      },
      onBargeIn: () => {
        if (this.state.status === 'running') {
          this._midBatchInterrupt = { kind: 'barge_in', ts: Date.now() }
        }
      },
      onTranscript: async (text, meta) => this.handleVoiceText(text, meta),
    })
  }

  _normalizeConfig(raw = {}) {
    const next = { ...DEFAULT_CONFIG }
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'fixedBottomBarY' && v !== undefined) { next.steadyBottomY = v; continue }
      if (k === 'burnCrisisBrake' && v !== undefined) { next.burnGuardEnabled = v; continue }
      if (k in DEFAULT_CONFIG && v !== undefined) next[k] = v
    }
    next.micMode = normalizeMicMode(next.micMode)
    const pttCheck = normalizePttKey(next.pttKey)
    next.pttKey = pttCheck.ok ? pttCheck.key : DEFAULT_PTT_KEY
    next.sttProvider = normalizeSttProvider(next.sttProvider)
    next.senseVoiceModelPath = String(next.senseVoiceModelPath || '').trim()
    next.ttsMuted = Boolean(next.ttsMuted)
    next.ttsVoice = normalizeTtsVoice(next.ttsVoice)
    next.hoverDelayMs = Math.max(10, Math.min(500, Number(next.hoverDelayMs) || 70))
    next.mousePreempt = Boolean(next.mousePreempt)
    const hasPetEnabled = raw.petEnabled !== undefined
    const hasShowPetOnBoot = raw.showPetOnBoot !== undefined
    next.petEnabled = hasPetEnabled
      ? Boolean(raw.petEnabled)
      : (hasShowPetOnBoot ? Boolean(raw.showPetOnBoot) : true)
    next.showPetOnBoot = next.petEnabled && (raw.showPetOnBoot !== false)
    next.autoBootNative = next.autoBootNative !== false
    next.steadyBottomY = Math.max(500, Math.min(980, Number(next.steadyBottomY) || 780))
    next.burnGuardEnabled = next.burnGuardEnabled !== false
    next.steadyGate = next.steadyGate !== false
    next.safetyBrake = next.safetyBrake !== false
    next.maxWidth = Math.max(480, Math.min(1920, Number(next.maxWidth) || 1280))
    next.jpegQuality = Math.max(35, Math.min(90, Number(next.jpegQuality) || 68))
    next.includeOcr = next.includeOcr !== false
    next.includeUia = Boolean(next.includeUia)
    next.voiceVadThreshold = Math.max(0.005, Math.min(0.2, Number(next.voiceVadThreshold) || 0.028))
    return next
  }

  _bindNativeEvents() {
    if (!this.native || typeof this.native.on !== 'function') return

    this._onPreempt = (ev) => {
      const reason = String(ev?.reason || 'esc_abort')
      if (reason === 'physical_mouse_takeover' && !this.config.mousePreempt) return
      this.stop(reason).catch((err) => this.log(`急停异常: ${String(err?.message ?? err)}`))
    }

    this._onToggleTakeover = (ev) => {
      this.toggleTakeover(ev?.hotkey || 'ctrl+alt+a').catch((err) => {
        this.log(`切换挂起/续打失败: ${String(err?.message ?? err)}`)
      })
    }

    this._onTogglePet = (ev) => {
      this.toggleDesktopPet(ev?.hotkey || 'ctrl+alt+p')
    }

    this._onSetPttKey = (ev) => {
      const pttCheck = normalizePttKey(ev?.pttKey)
      if (!pttCheck.ok) return
      const key = pttCheck.key
      this._capturingPttKey = false
      if (this.config.pttKey !== key) {
        this.updateConfig({ pttKey: key })
        this._pushSessionSync('ptt_key_changed', `桌宠无焦点录键已将按住说话 PTT 键改绑为: ${key}`)
      }
      this._syncDesktopPet()
    }

    this._onPttCaptureChanged = (ev) => {
      this._capturingPttKey = Boolean(ev?.capturingPttKey)
      this._syncDesktopPet()
    }

    this._onPetAction = (ev) => {
      this._handleNativePetAction(ev).catch((err) => this.log(`处理桌宠动作失败: ${String(err?.message ?? err)}`))
    }

    this._onOverlayAnnotated = (ev) => {
      this._userAnnotations = Array.isArray(ev?.annotations) ? ev.annotations : []
      this._annotateInteractive = Boolean(ev?.interactive)
      const coords = this._userAnnotations.map((a, i) => `#${i + 1}@(${a.x},${a.y})`).join(', ')
      this._pushSessionSync('red_circle', `玩家在屏幕画出 ${this._userAnnotations.length} 处红圈目标: ${coords}`, {
        annotations: this._userAnnotations,
      })
      if (this._userAnnotations.length > 0) {
        this._midBatchInterrupt = { kind: 'red_circle', annotations: this._userAnnotations.slice(), ts: Date.now() }
        if (!this._annotateInteractive && !this._petUi.speaking) {
          const prompt = `[srpgb 红圈标注] 玩家刚在屏幕标注了红圈坐标：${coords}。请结合当前盘面（必要时调用 srpgb_observe）回应或调整操作。`
          this.agentBridge.steer(prompt, { kind: 'red_circle', annotations: this._userAnnotations }).catch(() => {})
        }
      }
      this._syncDesktopPet()
    }

    this.native.on('preempt', this._onPreempt)
    this.native.on('toggle_takeover', this._onToggleTakeover)
    this.native.on('toggle_pet', this._onTogglePet)
    this.native.on('set_ptt_key', this._onSetPttKey)
    this.native.on('ptt_capture_changed', this._onPttCaptureChanged)
    this.native.on('pet_action', this._onPetAction)
    this.native.on('overlay_annotated', this._onOverlayAnnotated)
  }

  _pushSessionSync(kind, message, extra = {}) {
    const entry = { ts: Date.now(), kind, status: this.state.status, message: String(message || '').trim(), ...extra }
    this.sessionFeed.push(entry)
    if (this.sessionFeed.length > 60) this.sessionFeed.splice(0, this.sessionFeed.length - 60)
    this.emit('session_sync', entry)
    try { this.onSessionSync?.(entry) } catch { /* ignore */ }
    this.log(`[TUI-SYNC:${kind}] ${entry.message}`)
    return entry
  }

  getSessionFeed(limit = 16) { return this.sessionFeed.slice(-Math.max(1, limit)) }
  getConfig() { return { ...this.config } }

  updateConfig(patch = {}) {
    const prevPetEnabled = this.config.petEnabled
    const merged = { ...this.config, ...patch }
    if (!('petEnabled' in patch) && 'showPetOnBoot' in patch) {
      merged.petEnabled = Boolean(patch.showPetOnBoot)
    }
    const next = this._normalizeConfig(merged)
    this.config = next
    if (!next.petEnabled) this._petUi.awake = false
    else if (!prevPetEnabled && next.petEnabled) this._petUi.awake = true
    if (this.native && 'pttKey' in patch) this.native.pttKey = next.pttKey
    try { this.onConfigChange?.(sanitizePersistConfig(this.config)) } catch { /* ignore */ }
    this.emit('config', this.getConfig())
    this._syncDesktopPet()
    return this.getConfig()
  }

  getSnapshot() {
    return {
      ...this.state,
      annotations: this._userAnnotations.slice(),
      pendingEvents: this.agentBridge.peekPending(),
      sessionFeed: this.sessionFeed.slice(-16),
      config: this.getConfig(),
    }
  }

  hasNativePet() {
    if (this.native?.readyInfo && typeof this.native.readyInfo.nativePet === 'boolean') return this.native.readyInfo.nativePet
    if (typeof this.native?.supportsNativePet === 'boolean') return this.native.supportsNativePet
    return typeof this.native?.petUpdate === 'function'
  }

  _buildDesktopPetPayload() {
    return buildDesktopPetPayload({
      state: this.state,
      config: this.config,
      petUi: this._petUi,
      userAnnotations: this._userAnnotations,
      annotateInteractive: this._annotateInteractive,
      canAnnotate: Boolean(this.native?.overlayAnnotate),
      petHoldUntil: this._petHoldUntil,
      capturingPttKey: this._capturingPttKey,
    })
  }

  _syncDesktopPet() {
    if (!this.hasNativePet()) return
    const payload = this._buildDesktopPetPayload()
    if (!payload.visible) {
      if (this._nativePetShown) {
        this._nativePetShown = false
        this._petLastKey = ''
        this.native.petHide?.().catch(() => {})
      }
      return
    }
    const key = JSON.stringify(payload)
    if (key === this._petLastKey && this._nativePetShown) return
    this._petLastKey = key
    this._nativePetShown = true
    this.native.petUpdate?.(payload).catch(() => {})
  }

  updatePetUi(patch = {}) {
    const allowed = ['awake', 'listening', 'speaking', 'transcribing', 'rms', 'rmsPct', 'threshold', 'lastText', 'lastReply', 'lastSttMs', 'lastError']
    for (const k of allowed) {
      if (k in patch) this._petUi[k] = patch[k]
    }
    if (this.config.petEnabled === false) {
      if (this._nativePetShown) {
        this._nativePetShown = false
        this._petLastKey = ''
        this.native.petHide?.().catch(() => {})
      }
      return { ok: true, visible: false }
    }
    if (this._petUi.listening) this._petUi.awake = true
    if (patch.awake === false && !this._petUi.listening) this._petHoldUntil = 0
    this._syncDesktopPet()
    return { ok: true, visible: this._nativePetShown }
  }

  setPetVisible(visible, source = 'manual') {
    const nextVisible = Boolean(visible)
    if (!nextVisible) {
      this._petUi.awake = false
      this._capturingPttKey = false
      this._petHoldUntil = 0
      clearTimeout(this._petHoldTimer)
      this._nativePetShown = false
      this._petLastKey = ''
      this.updateConfig({ petEnabled: false, showPetOnBoot: false })
      if (typeof this.native?.petHide === 'function') {
        this.native.petHide().catch(() => {})
      }
      this._pushSessionSync('pet_visibility', `桌宠已隐藏 (${source})，后台语音与共驾继续运行，按 Ctrl+Alt+P 可随时唤回`)
      return { ok: true, visible: false, petEnabled: false, source }
    }
    this._petUi.awake = true
    this.updateConfig({ petEnabled: true, showPetOnBoot: true })
    this._syncDesktopPet()
    this._pushSessionSync('pet_visibility', `桌宠已显示 (${source})`)
    return { ok: true, visible: this._nativePetShown, petEnabled: true, source }
  }

  toggleDesktopPet(source = 'ctrl_alt_p') {
    const currentlyVisible = this.config.petEnabled !== false && (this._nativePetShown || this._petUi.awake)
    return this.setPetVisible(!currentlyVisible, source)
  }

  hideDesktopPet(source = 'manual') {
    return this.setPetVisible(false, source)
  }

  async bootDesktopAndVoice() {
    await this.voiceRuntime.applyConfig(this.config).catch(() => {})
    if (this.config.petEnabled && this.config.showPetOnBoot && this.hasNativePet()) {
      this._petUi.awake = true
      this._syncDesktopPet()
    } else if (this.config.petEnabled === false && this.hasNativePet()) {
      this._nativePetShown = false
      this._petLastKey = ''
      this.native.petHide?.().catch(() => {})
    }
  }

  async setAnnotateMode({ active = false } = {}) {
    this._annotateInteractive = Boolean(active)
    if (this.native?.overlayAnnotate) await this.native.overlayAnnotate({ active: this._annotateInteractive }).catch(() => {})
    this._syncDesktopPet()
    return { ok: true, active: this._annotateInteractive }
  }

  async clearOverlay(layer = 'annotation') {
    if (layer === 'annotation' || layer === 'all') {
      this._userAnnotations = []
      this._annotateInteractive = false
    }
    if (this.native?.overlayClear) await this.native.overlayClear(layer).catch(() => {})
    this._syncDesktopPet()
    return { ok: true, layer }
  }

  observe(opts) { return observeFrame(this, opts) }
  waitSteady(opts) { return waitSteadyFrame(this, opts) }
  executeActions(opts) { return executeActionBatch(this, opts) }

  async suspend(source = 'ctrl_alt_a') {
    this.state.status = 'paused_takeover'
    this.state.preemptReason = source
    this.state.summary = '已挂起（手动改牌中，再按 Ctrl+Alt+A 即重截新画面续打）'
    try { this._batchAbort?.abort(new Error(`suspend:${source}`)) } catch { /* ignore */ }
    await Promise.all([
      this.native.releaseInputs?.().catch(() => {}),
      this.native.disarmGuard?.({ endSession: false }).catch(() => {}),
      this.voiceRuntime.stopSpeaking().catch(() => {}),
      this.agentBridge.cancel(`srpgb_suspend:${source}`, { keepInbox: false }),
    ])
    this._pushSessionSync('takeover_suspend', `触发 ${source} 挂起：已松开键鼠并中止主会话在途步`)
    this._syncDesktopPet()
    return { ok: true, action: 'suspended', status: this.state.status }
  }

  async resumeFromTakeover(source = 'ctrl_alt_a', extraNote = '') {
    this.state.status = 'idle'
    this.state.preemptReason = ''
    this.state.summary = '已恢复共驾，正在重截最新盘面唤醒主会话'
    this._syncDesktopPet()

    const obs = await this.observe({ forceOcr: true }).catch(() => null)
    const notePart = extraNote ? ` 补充说明：${extraNote}` : ''
    const ocrSnippet = obs?.ocrText ? `\n最新 Win10 离线 OCR：\n${obs.ocrText}` : ''
    const steerMsg = `[srpgb 恢复续打] 玩家已完成手动改牌/走位并触发 ${source} 恢复共驾。${notePart}请以最新盘面为准继续决策（必要时调用 srpgb_observe 看图）。${ocrSnippet}`
    const steered = await this.agentBridge.steer(steerMsg, { kind: 'takeover_resume', source })
    this._pushSessionSync('takeover_resume', `触发 ${source} 恢复续打并重截新画面唤醒主会话`)
    return { ok: true, action: 'resumed', status: this.state.status, steered, observation: obs }
  }

  async toggleTakeover(source = 'ctrl_alt_a') {
    return this.state.status === 'paused_takeover'
      ? this.resumeFromTakeover(source)
      : this.suspend(source)
  }

  async stop(reason = 'esc_abort') {
    this.state.status = 'stopped'
    this.state.preemptReason = reason
    this.state.pendingApproval = null
    this.state.summary = `已彻底急停 (${reason})`
    try { this._batchAbort?.abort(new Error(`stop:${reason}`)) } catch { /* ignore */ }
    await Promise.all([
      this.native.releaseInputs?.().catch(() => {}),
      this.native.disarmGuard?.({ endSession: true }).catch(() => {}),
      this.voiceRuntime.stopSpeaking().catch(() => {}),
      this.agentBridge.cancel(`srpgb_stop:${reason}`, { keepInbox: false }),
    ])
    this._pushSessionSync('emergency_stop', `触发 ${reason} 急停：已物理松键并中止主会话`)
    this._syncDesktopPet()
    return { ok: true, status: this.state.status, reason }
  }

  resolveApproval(decision = 'skip', steerNote = '') {
    const apr = this.state.pendingApproval
    if (!apr) return { ok: false, reason: 'no_pending_approval' }
    this.state.pendingApproval = null
    if (decision === 'abort' || decision === 'stop') {
      this.stop('approval_abort').catch(() => {})
      return { ok: true, decision: 'abort' }
    }
    const isApprove = decision === 'approve' || decision === 'approve_burn'
    const sig = apr.signature || (apr.category ? buildRiskSignature(apr.category, apr.matchedTarget) : '')
    if (sig) {
      this._resolvedBurnDecisions.set(sig, isApprove ? 'approve_burn' : 'skip_burn')
    }
    this.state.status = 'idle'
    const summary = isApprove
      ? `玩家拍板批准（${apr.label || '烧牌抵伤'}）${steerNote ? `：${steerNote}` : ''}`
      : `玩家拍板拒绝烧牌，选择硬抗承受伤害${steerNote ? `：${steerNote}` : ''}`
    this.state.lastPetReply = isApprove ? '明白，已批准执行！' : '明白！不烧牌，咱们硬抗！'
    this._pushSessionSync('approval_decision', summary)
    this.agentBridge.steer(`[srpgb 烧牌拍板] ${summary}。请继续下一步操作。`, { kind: 'approval_decision', decision }).catch(() => {})
    this._syncDesktopPet()
    return { ok: true, decision: isApprove ? 'approve_burn' : 'skip_burn', signature: sig, summary }
  }

  async speakText(text, { force = false, dryRun = false } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim()
    if (!clean) return { ok: false, reason: 'empty' }
    this.state.lastPetReply = clean.slice(0, 64)
    this.updatePetUi({ lastReply: this.state.lastPetReply })
    if (this.config.ttsMuted && !force) {
      return { ok: true, muted: true, bubbleUpdated: true, text: clean }
    }
    const res = await this.voiceRuntime.speak(clean, { force, dryRun })
    return { ...res, bubbleUpdated: true, text: clean }
  }

  async handleVoiceText(text, meta = {}) {
    const parsed = parseLocalVoiceShortcut({
      text,
      engineStatus: this.state.status,
      pendingApproval: this.state.pendingApproval,
    })
    if (parsed.intent === 'empty') return parsed

    this._pushSessionSync('voice_command', `听到语音 (${meta.provider || this.config.sttProvider}): "${parsed.text}" -> ${parsed.intent}`)

    if (parsed.intent === 'skip_burn' || parsed.intent === 'approve_burn') {
      const res = this.resolveApproval(parsed.intent, parsed.text)
      if (!res.ok) {
        const reply = '当前没有待拍板的危机确认项'
        this.state.lastPetReply = reply
        this.updatePetUi({ lastText: parsed.text, lastReply: reply, lastSttMs: meta.sttMs || 0 })
        return { ...parsed, ok: false, reply, approvalResult: res }
      }
      this.updatePetUi({ lastText: parsed.text, lastReply: parsed.reply, lastSttMs: meta.sttMs || 0 })
      return { ...parsed, ok: true, approvalResult: res }
    }

    if (parsed.intent === 'hide_pet') {
      this._petUi.lastText = parsed.text
      this._petUi.lastReply = parsed.reply
      this._petUi.lastSttMs = meta.sttMs || 0
      this.setPetVisible(false, 'voice_hide_pet')
      return parsed
    }
    if (parsed.intent === 'show_pet') {
      this._petUi.lastText = parsed.text
      this._petUi.lastReply = parsed.reply
      this._petUi.lastSttMs = meta.sttMs || 0
      this.setPetVisible(true, 'voice_show_pet')
      return parsed
    }

    this.updatePetUi({ lastText: parsed.text, lastReply: parsed.reply, lastSttMs: meta.sttMs || 0 })

    if (parsed.intent === 'stop') { await this.stop('voice_stop'); return parsed }
    if (parsed.intent === 'suspend') { await this.suspend('voice_suspend'); return parsed }
    if (parsed.intent === 'resume') { await this.resumeFromTakeover('voice_resume'); return parsed }

    if (this.state.status === 'running') {
      this._midBatchInterrupt = { kind: 'voice', text: parsed.text, annotations: this._userAnnotations.slice(), ts: Date.now() }
    }
    const ctxLine = buildScreenContextForVoice(this._lastCap, this._userAnnotations)
    const prompt = [`[srpgb 玩家语音] ${parsed.text}`, ctxLine ? `[盘面摘要] ${ctxLine}` : ''].filter(Boolean).join('\n')
    const delivery = await this.agentBridge.steer(prompt, {
      kind: 'voice',
      text: parsed.text,
      annotations: this._userAnnotations.slice(),
    })
    return { ...parsed, delivery }
  }

  async _handleNativePetAction(ev) {
    const action = String(ev?.action || '')
    if (!action) return
    if (action === 'set_ptt_key' && ev?.pttKey) { this._onSetPttKey(ev); return }
    if (action === 'approve' || action === 'skip' || action === 'abort') { this.resolveApproval(action); return }
    if (action === 'stop') { await this.stop('desktop_pet_stop'); return }
    if (action === 'suspend') { await this.suspend('pet_suspend'); return }
    if (action === 'resume') { await this.resumeFromTakeover('pet_resume'); return }
    if (action === 'cycle_mic_mode' || action === 'toggle_mic') {
      const nextMode = nextInCycle(MIC_MODES, normalizeMicMode(this.config.micMode))
      this.updateConfig({ micMode: nextMode })
      await this.voiceRuntime.applyConfig(this.config).catch(() => {})
      this._pushSessionSync('voice_config', `桌宠切换收音档位 -> ${nextMode}`)
      return
    }
    if (action === 'toggle_tts_mute') {
      const nextMuted = !this.config.ttsMuted
      this.updateConfig({ ttsMuted: nextMuted })
      if (nextMuted) await this.voiceRuntime.stopSpeaking().catch(() => {})
      this._pushSessionSync('voice_config', `桌宠切换播报 -> ${nextMuted ? '静音' : this.config.ttsVoice}`)
      return
    }
    if (action === 'cycle_stt_provider') {
      const nextStt = nextInCycle(STT_PROVIDERS, normalizeSttProvider(this.config.sttProvider))
      this.updateConfig({ sttProvider: nextStt })
      this._pushSessionSync('voice_config', `桌宠切换识别引擎 -> ${nextStt}`)
      return
    }
    if (action === 'cycle_tts_voice') {
      const nextVoice = nextInCycle(TTS_VOICES.map((v) => v.id), normalizeTtsVoice(this.config.ttsVoice))
      this.updateConfig({ ttsVoice: nextVoice, ttsMuted: false })
      this._pushSessionSync('voice_config', `桌宠切换播报音色 -> ${nextVoice}`)
      return
    }
    if (action === 'prepare_voice') { prepareLocalSenseVoice(this.ctx, this.config); return }
    if (action === 'toggle_annotate') { await this.setAnnotateMode({ active: !this._annotateInteractive }); return }
    if (action === 'clear_annotations') { await this.clearOverlay('annotation'); return }
    if (action === 'dismiss') { this.setPetVisible(false, 'pet_dismiss'); return }
  }

  async dispose() {
    clearTimeout(this._petHoldTimer)
    try { this._batchAbort?.abort(new Error('engine_disposed')) } catch { /* ignore */ }
    if (this.native && typeof this.native.off === 'function') {
      if (this._onPreempt) this.native.off('preempt', this._onPreempt)
      if (this._onToggleTakeover) this.native.off('toggle_takeover', this._onToggleTakeover)
      if (this._onTogglePet) this.native.off('toggle_pet', this._onTogglePet)
      if (this._onSetPttKey) this.native.off('set_ptt_key', this._onSetPttKey)
      if (this._onPttCaptureChanged) this.native.off('ptt_capture_changed', this._onPttCaptureChanged)
      if (this._onPetAction) this.native.off('pet_action', this._onPetAction)
      if (this._onOverlayAnnotated) this.native.off('overlay_annotated', this._onOverlayAnnotated)
    }
    await this.voiceRuntime.dispose().catch(() => {})
    await this.native.dispose?.().catch(() => {})
  }
}
