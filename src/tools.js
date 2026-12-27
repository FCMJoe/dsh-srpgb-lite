/**
 * tools.js —— 方案 A 纯工具单脑：向 dsh-tui 主会话注册 4 个严格 JSON Schema 工具
 *
 *   1. srpgb_observe —— 全屏或 cropBox 两段式局部放大截屏 + Win10 离线 OCR 0..1000 坐标表 + 红圈标注 + 烧牌危机检测 + ImageBlock
 *   2. srpgb_act     —— 回合动作序列批处理（70ms Unity 悬停、底栏免误封、碰鼠不打断、烧牌前置硬刹停、步间热纠偏、尾帧 2D 稳态门控返图）
 *   3. srpgb_voice   —— A1 收音三档/CapsLock 与 PTT 改键、A2 双选 STT、A3 静音与 5 音色/speakText 播报、桌宠显隐与画圈
 *   4. srpgb_control —— 状态查看、独立 wait_steady 稳态等图、suspend/resume、approve_burn/skip_burn、stop、clear_annotations
 */

import { validateActionItem } from './action-runner.js'
import { normalizePttKey } from './native-bridge.js'
import { getVoiceStatus } from './voice.js'

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      text: { type: 'string' },
    },
    required: ['ok', 'text'],
    additionalProperties: true,
  },
  render(first, second) {
    // 兼容 DSH 0.3/0.4 render(result) 与旧版 render(args, result) 双签名
    const result = (second !== undefined && second !== null && typeof second === 'object') ? second : first
    const blocks = [{ type: 'text', text: String(result?.text ?? result?.note ?? '') }]
    if (result?._imageAttachment) {
      blocks.push({ type: 'image', attachment: result._imageAttachment })
    }
    return blocks
  },
}

function makeResult(text, ok = true, imageAttachment = null) {
  const out = { ok, text }
  if (imageAttachment) out._imageAttachment = imageAttachment
  return out
}

function formatAnnotationsLine(annotations = []) {
  if (!Array.isArray(annotations) || annotations.length === 0) return ''
  return `⭕ 屏幕红圈标注：${annotations.map((a, i) => `#${i + 1}@(${a.x},${a.y})`).join(', ')}`
}

function formatPendingEventsBlock(pending = []) {
  if (!Array.isArray(pending) || pending.length === 0) return ''
  return '📨 待读语音/事件：\n' + pending.map((e) => `  - [${e.kind}] ${e.text}`).join('\n')
}

function formatObservationText(obs, heading = '🖥️ 当前战棋盘面观测') {
  const fg = obs.foreground || {}
  const lines = [
    `${heading}：${fg.process || '?'} — 「${fg.title || ''}」 (${obs.width || 0}x${obs.height || 0})`,
  ]
  if (obs.cropApplied) {
    lines.push(`🔍 已局部放大：center=(${obs.cropApplied.x},${obs.cropApplied.y}) size=${obs.cropApplied.size}`)
  }
  const annLine = formatAnnotationsLine(obs.annotations)
  if (annLine) lines.push(annLine)
  if (obs.burnCrisis?.crisis) {
    lines.push(`🔥 烧牌危机警告：${obs.burnCrisis.reason}`)
  }
  const pendingBlock = formatPendingEventsBlock(obs.pendingEvents)
  if (pendingBlock) lines.push(pendingBlock)
  lines.push(`🔤 Win10 离线 OCR（0..1000 坐标，共 ${obs.ocrLines?.length || 0} 项）：`)
  lines.push(obs.ocrText || '（未检出 OCR 文本）')
  if (!obs._imageAttachment) {
    lines.push('（当前宿主未挂载 attachments.saveImage，已自动降级为纯文本 + OCR 坐标表）')
  }
  return lines.join('\n')
}

export function registerTools(ctx, { engine, saveConfig, log }) {
  const tools = ctx?.get?.('tools') ?? ctx?.tools
  if (!tools?.register) return () => {}

  const disposers = []
  const reg = (spec) => {
    try {
      const d = tools.register(spec)
      if (typeof d === 'function') disposers.push(d)
      else if (d && typeof d.dispose === 'function') disposers.push(() => d.dispose())
    } catch (err) {
      log?.(`注册工具失败 ${spec.name}: ${String(err?.message ?? err).slice(0, 160)}`)
    }
  }

  reg({
    name: 'srpgb_observe',
    description: '抓取《霜港迷城》当前全屏或 cropBox 两段式局部放大画面，提取 Win10 离线 OCR 0..1000 坐标表、屏幕红圈标注、前台窗口、烧牌危机标记与待读语音事件，并以 ImageBlock + TextBlock 直返主会话。',
    parameters: {
      type: 'object',
      properties: {
        cropBox: {
          type: 'object',
          description: '可选两段式局部放大区域（0..1000 归一化坐标）',
          properties: {
            x: { type: 'number', description: '中心 X (0..1000)' },
            y: { type: 'number', description: '中心 Y (0..1000)' },
            size: { type: 'number', description: '裁剪边长（64..1000，默认 320）' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        forceOcr: { type: 'boolean', description: '是否强制刷新 Win10 离线 OCR（默认 true）' },
        includeImage: { type: 'boolean', description: '是否保存并返回截图 ImageBlock（默认 true）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args = {}, exec = {}) {
      engine.agentBridge.captureAgent(exec?.agent)
      let cropBox = null
      if (args.cropBox !== undefined && args.cropBox !== null) {
        const cx = Number(args.cropBox.x)
        const cy = Number(args.cropBox.y)
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
          return makeResult('❌ cropBox.x 与 cropBox.y 必须为有效数字 (0..1000)', false)
        }
        const rawSize = args.cropBox.size === undefined ? 320 : Number(args.cropBox.size)
        cropBox = {
          x: Math.max(0, Math.min(1000, cx)),
          y: Math.max(0, Math.min(1000, cy)),
          size: Math.max(64, Math.min(1000, Number.isFinite(rawSize) ? rawSize : 320)),
        }
      }
      const obs = await engine.observe({
        forceOcr: args.forceOcr !== false,
        cropBox,
        includeImage: args.includeImage !== false,
      })
      return makeResult(formatObservationText(obs), true, obs._imageAttachment)
    },
  })

  reg({
    name: 'srpgb_act',
    description: '执行单步或本回合战棋动作序列批处理（click/double_click/right_click/move/drag/key/type/scroll/wait）：内置 Unity 70ms 悬停、底部固定确认/跳过栏豁免防误拉黑、碰鼠不打断、烧牌危机前置硬刹停、步间玩家语音/红圈热纠偏及末尾 2D UI 稳态门控返图。',
    parameters: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          description: '按序执行的战棋动作列表（1~16 项，坐标均为 0..1000 归一化）',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['click', 'double_click', 'right_click', 'move', 'drag', 'key', 'type', 'scroll', 'wait'],
                description: '动作类型',
              },
              x: { type: 'number', description: '目标 X 坐标 (0..1000)' },
              y: { type: 'number', description: '目标 Y 坐标 (0..1000)' },
              toX: { type: 'number', description: 'drag 终点 X (0..1000)' },
              toY: { type: 'number', description: 'drag 终点 Y (0..1000)' },
              key: { type: 'string', description: 'key 动作按键名，例如 Enter / Space / Ctrl+Z' },
              text: { type: 'string', description: 'type 动作要输入的文本' },
              enter: { type: 'boolean', description: 'type 动作输入后是否回车' },
              deltaY: { type: 'number', description: 'scroll 滚轮幅度（正向上、负向下）' },
              ms: { type: 'number', description: 'wait 动作毫秒数（10..10000）' },
              hoverDelayMs: { type: 'number', description: '覆盖本步悬停毫秒数（10..500）' },
            },
            required: ['type'],
            additionalProperties: false,
          },
        },
        hoverDelayMs: { type: 'number', description: '本批次默认 Unity 悬停延迟毫秒数（10..500，默认 70）' },
        waitSteadyAfter: { type: 'boolean', description: '批处理完成后是否等待 2D UI 稳态门控过滤动画（默认 true）' },
        observeAfter: { type: 'boolean', description: '批处理完成后是否带回最新截图与离线 OCR（默认 true）' },
      },
      required: ['actions'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args = {}, exec = {}) {
      engine.agentBridge.captureAgent(exec?.agent)
      if (!Array.isArray(args.actions) || args.actions.length === 0) {
        return makeResult('❌ actions 不能为空', false)
      }
      const clampNum = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : v)
      const sanitizedActions = args.actions.slice(0, 16).map((item) => ({
        ...item,
        x: clampNum(item.x, 0, 1000),
        y: clampNum(item.y, 0, 1000),
        toX: clampNum(item.toX, 0, 1000),
        toY: clampNum(item.toY, 0, 1000),
        ms: clampNum(item.ms, 10, 10000),
        hoverDelayMs: clampNum(item.hoverDelayMs, 10, 500),
      }))
      for (let i = 0; i < sanitizedActions.length; i++) {
        const err = validateActionItem(sanitizedActions[i])
        if (err) {
          return makeResult(`❌ 第 ${i + 1} 步动作参数无效：${err}`, false)
        }
      }
      const res = await engine.executeActions({
        actions: sanitizedActions,
        hoverDelayMs: clampNum(args.hoverDelayMs, 10, 500),
        waitSteadyAfter: args.waitSteadyAfter !== false,
        observeAfter: args.observeAfter !== false,
        signal: exec?.signal || null,
        execAgent: exec?.agent || null,
      })

      if (res.approvalNeeded) {
        const lines = [
          `🔥 已触发安全/烧牌前置硬刹停（状态=${res.status}，已执行 ${res.executed.length} 步）：`,
          `原因：${res.approvalNeeded.reason}`,
          '请询问玩家拍板“确认烧牌”或“别烧，硬抗”，确认后调用 srpgb_control(approve_burn/skip_burn)。',
          formatObservationText(res, '🖥️ 危机现场盘面'),
        ]
        return makeResult(lines.join('\n'), false, res._imageAttachment)
      }

      const okCount = res.executed.filter((s) => s.ok !== false).length
      const lines = [
        res.ok
          ? `🐳 动作序列执行完成 [${res.status}]（成功 ${okCount} 步，耗时 ${res.elapsedMs}ms）`
          : `⚠️ 动作序列未完成 [${res.status}]（成功 ${okCount}/${res.executed.length} 步，耗时 ${res.elapsedMs}ms）`,
      ]
      if (res.haltedReason) lines.push(`⚠️ 中途停点：${res.haltedReason}`)
      if (res.interruptInfo) {
        lines.push(`🎙️ 步间玩家热纠偏插话：${res.interruptInfo.text || JSON.stringify(res.interruptInfo.annotations || [])}`)
      }
      if (res.steady) {
        lines.push(`🧘 2D 稳态门控：settled=${res.steady.settled}，过滤动画废帧=${res.steady.suppressedFrames}，轮询=${res.steady.polls}次 (${res.steady.waitedMs}ms)`)
      }
      if (res.ocrText || res._imageAttachment) {
        lines.push(formatObservationText(res, '🖥️ 操作后最新盘面'))
      }
      return makeResult(lines.join('\n'), res.ok, res._imageAttachment)
    },
  })

  reg({
    name: 'srpgb_voice',
    description: '独立控制 A1 收音三档（always_on/ptt/off）与 PTT 按键/桌宠录键、A2 STT 引擎（sensevoice-local/deepseek-asr）、A3 静音与 5 种男女播报音色（Huihui/Yaoyao/Kangkang/stella/tide）、让鲸鱼娘 speakText 播报、控制桌宠显隐与画红圈模式。',
    parameters: {
      type: 'object',
      properties: {
        micMode: { type: 'string', enum: ['always_on', 'ptt', 'off'], description: 'A1 收音三档' },
        pttKey: { type: 'string', description: 'A1 按住说话快捷键名（默认 CapsLock，支持单键如 RightAlt/F8/MouseX1、修饰组合键如 Ctrl+Space/Alt+V/Ctrl+MouseX1，以及纯多修饰键如 Ctrl+Alt/Ctrl+Shift；自动拦截 Ctrl+Alt+A/P、Alt+Tab 等保留冲突热键）' },
        capturePttKey: { type: 'boolean', description: '是否触发桌宠 HUD 无焦点点按录键态' },
        sttProvider: { type: 'string', enum: ['sensevoice-local', 'deepseek-asr'], description: 'A2 语音转文字引擎' },
        senseVoiceModelPath: { type: 'string', description: '可选自定义 SenseVoiceSmall 本地模型目录' },
        ttsMuted: { type: 'boolean', description: 'A3 一键静音（true=只更新气泡不出声且不污染回声队列）' },
        ttsVoice: { type: 'string', enum: ['Huihui', 'Yaoyao', 'Kangkang', 'stella', 'tide'], description: 'A3 5 种可选音色' },
        speakText: { type: 'string', description: '让鲸鱼娘按当前音色简短播报并同步更新桌宠气泡' },
        petVisible: { type: 'boolean', description: '显示或隐藏桌面透明鲸鱼娘桌宠' },
        annotateMode: { type: 'boolean', description: '开启或关闭屏幕画红圈指路模式' },
      },
      required: [],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args = {}, exec = {}) {
      engine.agentBridge.captureAgent(exec?.agent)
      let validatedPttKey
      if (args.pttKey !== undefined) {
        const pttCheck = normalizePttKey(args.pttKey)
        if (!pttCheck.ok) {
          return makeResult(`❌ ${pttCheck.error}`, false)
        }
        validatedPttKey = pttCheck.key
      }

      const patch = {}
      if (args.micMode !== undefined) patch.micMode = args.micMode
      if (validatedPttKey !== undefined) patch.pttKey = validatedPttKey
      if (args.sttProvider !== undefined) patch.sttProvider = args.sttProvider
      if (args.senseVoiceModelPath !== undefined) patch.senseVoiceModelPath = args.senseVoiceModelPath
      if (args.ttsMuted !== undefined) patch.ttsMuted = Boolean(args.ttsMuted)
      if (args.ttsVoice !== undefined) patch.ttsVoice = args.ttsVoice

      if (Object.keys(patch).length > 0) {
        engine.updateConfig(patch)
        await saveConfig?.(engine.config)
        await engine.voiceRuntime.applyConfig(engine.config)
      }

      if (validatedPttKey !== undefined || args.capturePttKey !== undefined) {
        if (args.capturePttKey !== undefined) {
          engine._capturingPttKey = Boolean(args.capturePttKey)
        } else if (validatedPttKey !== undefined) {
          engine._capturingPttKey = false
        }
        if (engine.native?.setPttKey) {
          await engine.native.setPttKey(
            validatedPttKey,
            args.capturePttKey !== undefined ? { capturing: Boolean(args.capturePttKey) } : {}
          ).catch(() => {})
        }
        engine._syncDesktopPet()
      }

      if (args.petVisible !== undefined) {
        engine.setPetVisible(Boolean(args.petVisible), 'tool_srpgb_voice')
        await saveConfig?.(engine.config)
      }

      if (args.annotateMode !== undefined) {
        await engine.setAnnotateMode({ active: Boolean(args.annotateMode) })
      }

      let speakLine = ''
      if (args.speakText) {
        const sp = await engine.speakText(args.speakText)
        speakLine = sp.muted
          ? `\n💬 静音模式：仅更新桌宠气泡「${sp.text}」（未外放）`
          : `\n🗣️ 已播报：「${sp.text}」(${sp.provider || engine.config.ttsVoice})`
      }

      const cfg = engine.getConfig()
      const voiceStatus = args.senseVoiceModelPath !== undefined ? getVoiceStatus(ctx, cfg) : null
      const pathWarnLine = voiceStatus?.senseVoicePathWarning ? `\n⚠️ ${voiceStatus.senseVoicePathWarning}` : ''
      const petLine = cfg.petEnabled === false
        ? '已隐藏（后台收放音照常，按 Ctrl+Alt+P 或 petVisible:true 可随时唤回）'
        : '显示中（默认迷你挂件，右键开关面板，Ctrl+Alt+P 显隐）'
      return makeResult([
        `🎙️ A1 收音：${cfg.micMode} (PTT=${cfg.pttKey}) | A2 识别：${cfg.sttProvider}`,
        `🔊 A3 播报：${cfg.ttsMuted ? '静音（只听不说）' : `开启（音色=${cfg.ttsVoice}）`}`,
        `🐳 桌宠：${petLine} | 红圈：${engine._userAnnotations.length} 处${speakLine}${pathWarnLine}`,
      ].join('\n'))
    },
  })

  reg({
    name: 'srpgb_control',
    description: '控制共驾运行态：status（查看状态与回流）、wait_steady（独立运行 2D UI 稳态门控等待停稳返图）、suspend/resume（等价 Ctrl+Alt+A 挂起/续打）、approve_burn/skip_burn（烧牌危机拍板）、stop（等价 Esc 急停）、clear_annotations（清除红圈）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'wait_steady', 'suspend', 'resume', 'approve_burn', 'skip_burn', 'stop', 'clear_annotations', 'approve', 'skip', 'observe'],
          description: '控制动作名',
        },
        note: { type: 'string', description: '拍板或续打时附带的补充说明（可选）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args = {}, exec = {}) {
      engine.agentBridge.captureAgent(exec?.agent)
      const act = args.action || 'status'

      if (act === 'stop') {
        const r = await engine.stop('tool_control_stop')
        return makeResult(`🛑 已彻底急停（状态=${r.status}），已松开键鼠。`)
      }
      if (act === 'suspend') {
        const r = await engine.suspend('tool_control_suspend')
        return makeResult(`🖐️ 已挂起代打（状态=${r.status}）。改完牌后按 Ctrl+Alt+A 或调用 resume 即重截盘面续打。`)
      }
      if (act === 'resume') {
        const r = await engine.resumeFromTakeover('tool_control_resume', args.note || '')
        return makeResult(
          `▶️ 已恢复共驾并重截盘面。${r.observation ? '\n' + formatObservationText(r.observation, '🖥️ 恢复后盘面') : ''}`,
          true,
          r.observation?._imageAttachment || null
        )
      }
      if (act === 'approve_burn' || act === 'approve' || act === 'skip_burn' || act === 'skip') {
        const normalized = (act === 'approve_burn' || act === 'approve') ? 'approve_burn' : 'skip_burn'
        const r = engine.resolveApproval(normalized, args.note || '')
        return makeResult(r.ok ? `✓ ${r.summary}` : '当前没有待拍板的危机弹窗。', r.ok)
      }
      if (act === 'clear_annotations') {
        await engine.clearOverlay('annotation')
        return makeResult('🧹 已清除屏幕红圈标注。')
      }
      if (act === 'wait_steady') {
        const res = await engine.waitSteady({ signal: exec?.signal || null })
        if (!res.ok) return makeResult(`⚠️ 稳态等待未完成（polls=${res.polls}，suppressed=${res.suppressedFrames}）`, false)
        const text = [
          `🧘 2D 稳态门控就绪：settled=${res.settled}，过滤动画废帧=${res.suppressedFrames}，耗时 ${res.waitedMs}ms`,
          formatObservationText(res, '🖥️ 稳态盘面'),
        ].join('\n')
        return makeResult(text, true, res._imageAttachment)
      }
      if (act === 'observe') {
        const obs = await engine.observe({ forceOcr: true })
        return makeResult(formatObservationText(obs), true, obs._imageAttachment)
      }

      const snap = engine.getSnapshot()
      const cfg = snap.config
      const feed = engine.getSessionFeed(8)
      const lines = [
        `状态：${snap.status} | 累计动作：${snap.totalActions} | 悬停：${cfg.hoverDelayMs}ms | 2D稳态：${cfg.steadyGate ? 'ON' : 'OFF'} | 碰鼠打断：${cfg.mousePreempt ? 'ON' : 'OFF'}`,
        `语音：收音=${cfg.micMode} (PTT=${cfg.pttKey}) | 识别=${cfg.sttProvider} | 播报=${cfg.ttsMuted ? '静音' : cfg.ttsVoice}`,
        `桌宠：${cfg.petEnabled === false ? '已隐藏（Ctrl+Alt+P 可唤回）' : '显示中（默认迷你挂件，右键开关面板，Ctrl+Alt+P 显隐）'}`,
      ]
      if (snap.pendingApproval) {
        lines.push(`🔥 待拍板：${snap.pendingApproval.label} — ${snap.pendingApproval.reason}`)
      }
      if (feed.length) {
        lines.push('📡 最近共驾回流：\n' + feed.map((e) => `  - [${e.kind}] ${e.message}`).join('\n'))
      }
      return makeResult(lines.join('\n'))
    },
  })

  return () => {
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* ignore */ }
    }
  }
}
