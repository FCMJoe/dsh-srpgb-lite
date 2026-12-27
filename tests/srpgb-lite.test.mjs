import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SrpgbEngine } from '../src/index.js'
import { registerTools } from '../src/tools.js'
import { isExemptFixedGameButton, detectFrosthavenBurnCrisis } from '../src/steady-gate.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(TEST_DIR, '..')
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='

function assertDshUserMessage(msg) {
  assert.equal(typeof msg === 'object' && msg !== null, true, 'agent.steer must receive DSH UserMessage object, not bare string')
  assert.equal(typeof msg.id === 'string' && msg.id.length > 0, true)
  assert.equal(msg.role, 'user')
  assert.equal(Array.isArray(msg.content) && msg.content[0]?.type === 'text' && typeof msg.content[0]?.text === 'string', true)
  assert.equal(msg.source?.kind, 'user')
}

function assertDshCancelCause(cause) {
  assert.equal(typeof cause === 'object' && cause !== null, true, 'agent.cancel must receive DSH AgentCancelCause object, not bare string')
  assert.equal(['user', 'parent', 'hook', 'disposed'].includes(cause.kind), true)
  if (cause.kind === 'hook') assert.equal(typeof cause.reason === 'string' && cause.reason.length > 0, true)
}

class ActMockNative extends EventEmitter {
  constructor(frames = []) {
    super()
    this.platform = 'win32'
    this.supportsNativePet = true
    this.frames = frames
    this.frameIdx = 0
    this.actions = []
    this.petPayloads = []
    this.inputsReleased = 0
    this.disposed = false
  }
  async armGuard(opts = {}) { this.lastArmOpts = opts; return { ok: true, armed: true } }
  async disarmGuard() { return { ok: true, armed: false } }
  async releaseInputs() { this.inputsReleased++; return { ok: true } }
  async capture() {
    const idx = Math.min(this.frameIdx, Math.max(0, this.frames.length - 1))
    if (this.frameIdx < this.frames.length - 1) this.frameIdx++
    const base = this.frames[idx] || {}
    return {
      ok: true,
      frameGen: idx + 1,
      captureTs: Date.now(),
      width: 1280,
      height: 720,
      jpegBase64: TINY_JPEG_B64,
      hash: base.hash || `000000000000000${idx + 1}`,
      boardHash: base.boardHash || `111111111111111${idx + 1}`,
      ui2dHash: base.ui2dHash || '2222222222222221',
      foreground: base.foreground || { process: 'Frosthaven', title: 'Frosthaven' },
      elements: base.elements || [],
      ocrLines: base.ocrLines || [],
      dialogTexts: base.dialogTexts || [],
      timingMs: { ocr: 15 },
    }
  }
  async crop({ x, y, size }) {
    return { ok: true, x, y, size, jpegBase64: TINY_JPEG_B64 }
  }
  async fastHash() {
    return { ok: true, hash: '1111111111111111', boardHash: '2222222222222222', ui2dHash: '3333333333333333' }
  }
  async act(payload) {
    this.actions.push(payload)
    if (this.onAct) await this.onAct(payload, this.actions.length)
    return { ok: true, action: payload.action, hoverMs: payload.hoverMs ?? 70 }
  }
  async petUpdate(payload) { this.petPayloads.push(payload); return { ok: true } }
  async petHide() { return { ok: true } }
  async overlayAnnotate() { return { ok: true } }
  async overlayClear() { return { ok: true } }
  async micConfig({ mode = 'off' } = {}) { return { ok: true, mode, handleOpen: mode !== 'off' } }
  async ttsStop() { return { ok: true } }
  async dispose() { this.disposed = true }
}

test('S-04: srpgb_act batch 70ms Unity hover, bottom bar 5x click exemption, touch-mouse coexistence, ImageBlock & graceful no-attachments fallback', async () => {
  const frames = [
    { ocrLines: [{ text: '确认', x: 500, y: 940, box: [460, 920, 540, 960], zone: 'ui_2d' }] },
    { ocrLines: [{ text: '回合结束', x: 500, y: 940, box: [460, 920, 540, 960], zone: 'ui_2d' }] },
  ]
  const mockNative = new ActMockNative(frames)
  const savedImages = []
  const tools = new Map()
  const ctxWithAttachments = {
    tools: { register: (s) => { tools.set(s.name, s); return () => {} } },
    attachments: {
      async saveImage(img) {
        savedImages.push(img)
        return { id: `img_${savedImages.length}`, mediaType: img.mediaType }
      },
    },
  }

  const engine = new SrpgbEngine(ctxWithAttachments, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })
  registerTools(ctxWithAttachments, { engine })

  assert.equal(engine.config.hoverDelayMs, 70)
  assert.equal(engine.config.mousePreempt, false)
  assert.equal(isExemptFixedGameButton({ a: 'click', x: 500, y: 940 }, frames[0], { fixedBottomBarY: 780 }), true)

  // 批处理连点 5 次底部固定「确认」栏 + 途中碰物理鼠标 -> 全部 5 次执行不拉黑、不中断！
  mockNative.onAct = async (_p, count) => {
    if (count === 2) {
      mockNative.emit('preempt', { reason: 'physical_mouse_takeover' })
    }
  }

  const actTool = tools.get('srpgb_act')
  const res = await actTool.execute({
    actions: [
      { type: 'click', x: 500, y: 940 },
      { type: 'click', x: 500, y: 940 },
      { type: 'click', x: 500, y: 940 },
      { type: 'click', x: 500, y: 940 },
      { type: 'click', x: 500, y: 940 },
    ],
    waitSteadyAfter: false,
    observeAfter: true,
  })
  assert.equal(res.ok, true)
  assert.equal(mockNative.actions.length, 5, '5 consecutive bottom-bar clicks must all execute')
  assert.equal(mockNative.actions[0].hoverMs, 70, 'default 70ms Unity hover must be passed')

  const rendered = actTool.output.render(res)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[1].type, 'image')
  assert.equal(rendered[1].attachment.id, 'img_1')

  // 无 attachments 时 srpgb_observe 必须优雅降级为纯文本 + OCR 坐标表（不抛错、仅 1 个 TextBlock）
  const plainTools = new Map()
  const ctxNoAttach = { tools: { register: (s) => { plainTools.set(s.name, s); return () => {} } } }
  const plainEngine = new SrpgbEngine(ctxNoAttach, { native: new ActMockNative(frames) })
  registerTools(ctxNoAttach, { engine: plainEngine })
  const obsOut = await plainTools.get('srpgb_observe').execute({ cropBox: { x: 500, y: 900, size: 256 } })
  const plainBlocks = plainTools.get('srpgb_observe').output.render(obsOut)
  assert.equal(plainBlocks.length, 1)
  assert.equal(plainBlocks[0].type, 'text')
  assert.match(plainBlocks[0].text, /自动降级为纯文本/)

  await engine.dispose()
  await plainEngine.dispose()
})

test('O2: non-bottom card banner ("旗手 先攻18 攻击4" @ y=372) MUST NOT be exempt & 4x click triggers repeated_non_bottom_click_guard', async () => {
  const bannerFrame = {
    ocrLines: [
      { text: '旗手 先攻18 攻击4', x: 300, y: 372, box: [210, 355, 390, 390], zone: 'board_3d' },
      { text: '移动 3 选择 开始', x: 520, y: 410, box: [440, 395, 600, 425], zone: 'board_3d' },
      { text: '确认', x: 500, y: 940, box: [460, 920, 540, 960], zone: 'ui_2d' },
    ],
  }
  assert.equal(isExemptFixedGameButton({ a: 'click', x: 300, y: 372 }, bannerFrame, { fixedBottomBarY: 780 }), false)
  assert.equal(isExemptFixedGameButton({ a: 'click', x: 520, y: 410 }, bannerFrame, { fixedBottomBarY: 780 }), false)
  assert.equal(isExemptFixedGameButton({ a: 'click', x: 500, y: 940 }, bannerFrame, { fixedBottomBarY: 780 }), true)

  const mockNative = new ActMockNative([bannerFrame])
  const engine = new SrpgbEngine({}, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })
  const out = await engine.executeActions({
    actions: [
      { type: 'click', x: 300, y: 372 },
      { type: 'click', x: 300, y: 372 },
      { type: 'click', x: 300, y: 372 },
      { type: 'click', x: 300, y: 372 },
    ],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(out.ok, false)
  assert.equal(out.executed.length, 3, '4th repeated non-bottom click on card banner must be blocked')
  assert.match(out.haltedReason, /repeated_non_bottom_click_guard\(300,372\)/)
  await engine.dispose()
})

test('S-04: mid-batch player voice/red-circle hot-steer safely stops remaining stale actions', async () => {
  const mockNative = new ActMockNative([{ ocrLines: [{ text: '六角格棋盘', x: 400, y: 400, zone: 'board_3d' }] }])
  const steered = []
  const engine = new SrpgbEngine({
    agents: { list: () => [{ id: 'main', async steer(m) { assertDshUserMessage(m); steered.push(m) } }] },
  }, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })

  mockNative.onAct = async (_p, count) => {
    if (count === 1) {
      mockNative.emit('overlay_annotated', { count: 1, interactive: false, annotations: [{ x: 620, y: 440 }] })
      await engine.handleVoiceText('等等，改打红圈左边那个怪', { provider: 'sensevoice-local', sttMs: 30 })
    }
  }

  const out = await engine.executeActions({
    actions: [
      { type: 'click', x: 200, y: 200 },
      { type: 'click', x: 300, y: 300 },
      { type: 'click', x: 400, y: 400 },
    ],
    waitSteadyAfter: false,
    observeAfter: true,
  })
  assert.equal(out.executed.length, 1, 'must stop remaining stale actions after player voice hot-steer')
  assert.match(out.haltedReason, /interrupted_by_/)
  assert.equal(steered.some((m) => m.content[0].text.includes('改打红圈左边那个怪')), true)
  await engine.dispose()
})

test('S-06: Frosthaven Burn/Loss crisis pre-click hard brake (pet-ask.png) + voice "别烧，硬抗" + Esc <1s + SIGKILL 0-residue', async () => {
  const burnPopupFrame = {
    hash: '3000000000000001',
    ocrLines: [
      { text: '承受致死伤害：焚烧 1 张手牌抵消伤害，或承受伤害', x: 500, y: 460, zone: 'board_3d' },
      { text: '焚烧手牌', x: 410, y: 610, zone: 'board_3d' },
      { text: '承受伤害', x: 590, y: 610, zone: 'board_3d' },
    ],
  }
  const normalFrame = {
    hash: '3000000000000002',
    ocrLines: [{ text: '普通回合棋盘，无烧牌弹窗', x: 500, y: 500, zone: 'board_3d' }],
  }
  const burnFrames = [
    burnPopupFrame, // 1. 首次前置检查触发烧牌危机硬刹停
    burnPopupFrame, // 2. 玩家说“别烧，硬抗”后误点「焚烧手牌」应仍被拦截
    burnPopupFrame, // 3. 改点同一弹窗「承受伤害」前置帧
    normalFrame,    // 4. 点掉弹窗后普通帧 -> 自动清空 _resolvedBurnDecisions
    burnPopupFrame, // 5. 新回合再次遭遇烧牌弹窗 -> 必须重新触发硬刹停
    burnPopupFrame, // 6. 玩家说“确认烧牌”后点击「焚烧手牌」放行
    normalFrame,    // 7. 弹窗关闭后的普通帧 -> 清空拍板记录
    burnPopupFrame, // 8. 第三次遭遇新烧牌弹窗 -> 确认无 burnApprovedGen 永久泄漏，再次刹停
  ]
  assert.equal(detectFrosthavenBurnCrisis(burnPopupFrame).crisis, true)

  const mockNative = new ActMockNative(burnFrames)
  const steered = []
  const cancelled = []
  const engine = new SrpgbEngine({
    agents: {
      list: () => [{
        id: 'main',
        async steer(m) { assertDshUserMessage(m); steered.push(m) },
        async cancel(cause, opts) { assertDshCancelCause(cause); cancelled.push({ cause, opts }) },
      }],
    },
  }, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })

  // 1) 遇到烧牌危机弹窗：srpgb_act 在任何点击前硬刹停并切 pet-ask.png
  const actRes = await engine.executeActions({
    actions: [{ type: 'click', x: 410, y: 610 }],
    waitSteadyAfter: false,
  })
  assert.equal(actRes.ok, false)
  assert.equal(actRes.status, 'awaiting_approval')
  assert.equal(actRes.approvalNeeded?.category, 'frosthaven_burn_crisis')
  assert.equal(mockNative.actions.length, 0, 'MUST NOT click before player approves/skips burn crisis')
  assert.match(engine._buildDesktopPetPayload().spritePath, /pet-ask\.png$/)

  // 2) 玩家口头说“别烧，硬抗” -> 本地确定性解析为 skip_burn 并通知主会话
  const voiceDecision = await engine.handleVoiceText('别烧，硬抗', { provider: 'sensevoice-local', sttMs: 32 })
  assert.equal(voiceDecision.intent, 'skip_burn')
  assert.equal(engine.state.status, 'idle')
  assert.equal(steered.some((m) => m.content[0].text.includes('硬抗')), true)

  // 3) skip_burn 后若误点同一弹窗的「焚烧手牌」(410, 610)，仍必须被 assessActionRisk 拦截不执行
  const mistakenBurn = await engine.executeActions({
    actions: [{ type: 'click', x: 410, y: 610 }],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(mistakenBurn.ok, false)
  assert.equal(mistakenBurn.status, 'awaiting_approval')
  assert.equal(mistakenBurn.approvalNeeded?.category, 'frosthaven_burn_crisis')
  assert.equal(mockNative.actions.length, 0, 'skip_burn must still block clicking the Burn Card button')

  // 4) skip_burn 后点击同一弹窗的「承受伤害」(590, 610) 顺利执行且不发生二次死锁；随后普通帧自动清空状态
  const tankRes = await engine.executeActions({
    actions: [{ type: 'click', x: 590, y: 610 }],
    waitSteadyAfter: false,
    observeAfter: true,
  })
  assert.equal(tankRes.ok, true, 'clicking Take Damage after skip_burn must succeed without deadlock')
  assert.equal(mockNative.actions.length, 1)
  assert.equal(mockNative.actions[0].x, 590)
  assert.equal(mockNative.actions[0].y, 610)
  assert.equal(engine._resolvedBurnDecisions.size, 0, 'normal frame without burn popup must clear resolved burn decisions')

  // 5) 切过普通帧后再次出现新烧牌弹窗：必须重新触发硬刹停，批准后放行，弹窗关闭后再次恢复保护（无 burnApprovedGen 永久泄漏）
  const nextCrisis = await engine.executeActions({
    actions: [{ type: 'click', x: 410, y: 610 }],
    waitSteadyAfter: false,
  })
  assert.equal(nextCrisis.ok, false)
  assert.equal(nextCrisis.status, 'awaiting_approval')
  assert.equal(mockNative.actions.length, 1)

  const approveVoice = await engine.handleVoiceText('确认烧牌', { provider: 'sensevoice-local', sttMs: 28 })
  assert.equal(approveVoice.intent, 'approve_burn')
  const approvedBurn = await engine.executeActions({
    actions: [{ type: 'click', x: 410, y: 610 }],
    waitSteadyAfter: false,
    observeAfter: true,
  })
  assert.equal(approvedBurn.ok, true, 'approve_burn must allow clicking Burn Card on current popup')
  assert.equal(mockNative.actions.length, 2)
  assert.equal(engine._resolvedBurnDecisions.size, 0, 'resolved burn decisions must clear once popup closes')

  const thirdCrisis = await engine.executeActions({
    actions: [{ type: 'click', x: 410, y: 610 }],
    waitSteadyAfter: false,
  })
  assert.equal(thirdCrisis.ok, false)
  assert.equal(thirdCrisis.status, 'awaiting_approval', 'future round burn popup must re-trigger brake with zero approval leak')
  assert.equal(mockNative.actions.length, 2)

  // 6) Esc <1s 物理松键并联动 agent.cancel
  const escT0 = performance.now()
  mockNative.emit('preempt', { reason: 'esc_abort' })
  await new Promise((r) => setTimeout(r, 30))
  const escMs = performance.now() - escT0
  assert.equal(escMs < 1000, true)
  assert.equal(engine.state.status, 'stopped')
  assert.equal(mockNative.inputsReleased >= 1, true)
  assert.equal(cancelled.length >= 1, true)
  await engine.dispose()

  // 4) 真机父进程 SIGKILL 强杀 -> 原生 SrpgbNative 进程 100% 同步清零无残留
  const isPidAlive = (pid) => {
    try { process.kill(pid, 0); return true } catch { return false }
  }
  const childScript = `
    import { NativeBridge } from './src/native-bridge.js';
    const b = new NativeBridge();
    const info = await b.ensureStarted();
    await b.petUpdate({ visible: true, title: 'ZeroResidueTest', body: 'Watchdog probe', buttons: [] });
    process.stdout.write('NATIVE_PID=' + info.pid + '\\n');
    setInterval(() => {}, 1000);
  `
  const hostChild = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const nativePid = await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('hostChild boot timeout')), 8000)
    hostChild.stdout.setEncoding('utf8')
    hostChild.stdout.on('data', (chunk) => {
      out += chunk
      const m = out.match(/NATIVE_PID=(\d+)/)
      if (m) { clearTimeout(timer); resolve(Number(m[1])) }
    })
    hostChild.once('error', reject)
  })

  assert.equal(isPidAlive(hostChild.pid), true)
  assert.equal(isPidAlive(nativePid), true)

  process.kill(hostChild.pid, 'SIGKILL')
  try { hostChild.stdin?.destroy() } catch {}
  try { hostChild.stdout?.destroy() } catch {}
  try { hostChild.stderr?.destroy() } catch {}

  let exitedCleanly = false
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 60))
    if (!isPidAlive(nativePid)) { exitedCleanly = true; break }
  }
  assert.equal(exitedCleanly, true, `SrpgbNative (${nativePid}) MUST exit with 0 residue after SIGKILL`)
})

test('V1: burn crisis skip_burn -> blocked click carries signature -> re-approve via voice & pet button -> executes & resets on normal frame + truthful no-pending feedback', async () => {
  const burnPopupFrame = {
    hash: '4000000000000001',
    ocrLines: [
      { text: '承受致死伤害：焚烧 1 张手牌抵消伤害，或承受伤害', x: 500, y: 460, zone: 'board_3d' },
      { text: '焚烧手牌', x: 410, y: 610, zone: 'board_3d' },
      { text: '承受伤害', x: 590, y: 610, zone: 'board_3d' },
    ],
  }
  const normalFrame = {
    hash: '4000000000000002',
    ocrLines: [{ text: '普通回合棋盘，无烧牌弹窗', x: 500, y: 500, zone: 'board_3d' }],
  }
  const destructiveFrame = {
    hash: '4000000000000003',
    ocrLines: [{ text: '永久删除', x: 450, y: 520, zone: 'board_3d' }],
  }
  const frames = [
    burnPopupFrame,   // 1. 首次前置硬刹停
    burnPopupFrame,   // 2. 说"别烧，硬抗"后点「焚烧手牌」被 assessActionRisk 拦截且带 signature
    burnPopupFrame,   // 3. 语音改口"确认烧牌"后再点「焚烧手牌」放行
    normalFrame,      // 4. 弹窗消失普通帧 -> 自动清空
    burnPopupFrame,   // 5. 新弹窗再次前置刹停（测试桌宠 approve 按钮改口路径）
    burnPopupFrame,   // 6. 先 skip_burn 后点「焚烧手牌」再拦截
    burnPopupFrame,   // 7. 桌宠 pet_action(approve) 改口后再点「焚烧手牌」放行
    normalFrame,      // 8. 弹窗消失普通帧 -> 自动清空
    burnPopupFrame,   // 9. 第三次新弹窗再次前置刹停
    destructiveFrame, // 10. 非烧牌高危动作拦截
    destructiveFrame, // 11. 人工 approve 后放行并立即消费清除
    destructiveFrame, // 12. 再次点击同一非烧牌高危目标重新被拦
  ]

  const mockNative = new ActMockNative(frames)
  const engine = new SrpgbEngine({
    agents: { list: () => [{ id: 'main', async steer(m) { assertDshUserMessage(m) } }] },
  }, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })

  // === 路径 A：语音先拒绝（skip_burn）后改口批准（确认烧牌） ===
  // 1) 前置硬刹停
  const step1 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false })
  assert.equal(step1.ok, false)
  assert.equal(step1.status, 'awaiting_approval')
  const expectedSig = step1.approvalNeeded?.signature
  assert.equal(typeof expectedSig === 'string' && expectedSig.startsWith('burn_crisis:'), true)

  // 2) 说"别烧，硬抗"
  const step2 = await engine.handleVoiceText('别烧，硬抗', { provider: 'sensevoice-local', sttMs: 25 })
  assert.equal(step2.intent, 'skip_burn')
  assert.equal(step2.ok, true)
  assert.equal(engine._resolvedBurnDecisions.get(expectedSig), 'skip_burn')

  // 3) 点「焚烧手牌」被拦且 approvalNeeded.signature 非空并与预检签名一致
  const step3 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false, observeAfter: false })
  assert.equal(step3.ok, false)
  assert.equal(step3.status, 'awaiting_approval')
  assert.equal(step3.approvalNeeded?.signature, expectedSig, 'assessActionRisk burn block must inherit non-empty preflight signature')
  assert.equal(engine.state.pendingApproval?.signature, expectedSig)
  assert.equal(mockNative.actions.length, 0)

  // 4) 改口说"确认烧牌" -> 将 _resolvedBurnDecisions 覆盖为 approve_burn
  const step4 = await engine.handleVoiceText('确认烧牌', { provider: 'sensevoice-local', sttMs: 22 })
  assert.equal(step4.intent, 'approve_burn')
  assert.equal(step4.ok, true)
  assert.equal(engine._resolvedBurnDecisions.get(expectedSig), 'approve_burn')

  // 5) 再点「焚烧手牌」成功放行执行（ok: true, executed.length === 1），并随普通帧自动清空
  const step5 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false, observeAfter: true })
  assert.equal(step5.ok, true)
  assert.equal(step5.executed.length, 1)
  assert.equal(mockNative.actions.length, 1)
  assert.equal(engine._resolvedBurnDecisions.size, 0, 'normal frame must clear burn decisions')

  // === 路径 B：桌宠 approve 按钮改口路径 + 新弹窗再次刹停 ===
  // 6) 新弹窗再次刹停 -> 先拒绝 -> 误点被拦 -> 桌宠 approve 按钮改口 -> 放行执行 -> 普通帧清空 -> 再遇新弹窗再次刹停
  const petStep1 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false })
  assert.equal(petStep1.ok, false)
  assert.equal(petStep1.status, 'awaiting_approval')
  await engine.handleVoiceText('别烧，硬抗', { provider: 'sensevoice-local', sttMs: 20 })
  const petStep3 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false, observeAfter: false })
  assert.equal(petStep3.ok, false)
  assert.equal(petStep3.approvalNeeded?.signature, expectedSig)

  mockNative.emit('pet_action', { action: 'approve' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(engine._resolvedBurnDecisions.get(expectedSig), 'approve_burn')

  const petStep5 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false, observeAfter: true })
  assert.equal(petStep5.ok, true)
  assert.equal(petStep5.executed.length, 1)
  assert.equal(mockNative.actions.length, 2)
  assert.equal(engine._resolvedBurnDecisions.size, 0)

  const petStep6 = await engine.executeActions({ actions: [{ type: 'click', x: 410, y: 610 }], waitSteadyAfter: false })
  assert.equal(petStep6.ok, false)
  assert.equal(petStep6.status, 'awaiting_approval', 'new burn popup after normal frame must brake again')

  // 若 status 残留 awaiting_approval 但已无 pendingApproval，handleVoiceText 必须如实反馈，绝不虚报“已批准”
  engine.state.pendingApproval = null
  const noPendingRes = await engine.handleVoiceText('确认烧牌', { provider: 'sensevoice-local', sttMs: 18 })
  assert.equal(noPendingRes.ok, false)
  assert.match(noPendingRes.reply, /当前没有待拍板的危机确认项/)
  assert.equal(engine.state.lastPetReply, '当前没有待拍板的危机确认项')
  engine.state.status = 'idle'

  // 非烧牌高危动作：带确定性 risk: 签名，经人工 approve 后放行一次并立即消费清除
  const delBlock1 = await engine.executeActions({ actions: [{ type: 'click', x: 450, y: 520 }], waitSteadyAfter: false, observeAfter: false })
  assert.equal(delBlock1.ok, false)
  assert.equal(delBlock1.approvalNeeded?.signature, 'risk:destructive:永久删除')
  const delApprove = engine.resolveApproval('approve')
  assert.equal(delApprove.ok, true)
  const delExec = await engine.executeActions({ actions: [{ type: 'click', x: 450, y: 520 }], waitSteadyAfter: false, observeAfter: false })
  assert.equal(delExec.ok, true)
  assert.equal(delExec.executed.length, 1)
  assert.equal(engine._resolvedBurnDecisions.has('risk:destructive:永久删除'), false, 'non-burn risk approval must be consumed after execution')
  const delBlock2 = await engine.executeActions({ actions: [{ type: 'click', x: 450, y: 520 }], waitSteadyAfter: false, observeAfter: false })
  assert.equal(delBlock2.ok, false, 'subsequent click on non-burn risk target must brake again after approval consumption')

  await engine.dispose()
})

test('SRP-FIX-15: srpgb_act & executeActions wire key->combo+key, reject empty/missing fields, and propagate native.act ok:false', async () => {
  const mockNative = new ActMockNative([{ ocrLines: [{ text: '棋盘', x: 500, y: 500, zone: 'board_3d' }] }])
  const tools = new Map()
  const mockCtx = { tools: { register: (s) => { tools.set(s.name, s); return () => {} } } }
  const engine = new SrpgbEngine(mockCtx, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true, burnGuardEnabled: false },
  })
  registerTools(mockCtx, { engine })
  const actTool = tools.get('srpgb_act')

  // 1) srpgb_act 入口参数校验：空 key / 缺坐标 click / 缺终点 drag 必须立即返回 ok:false 且 0 原生投递
  for (const badAction of [
    { type: 'key', key: '' },
    { type: 'key', key: '   ' },
    { type: 'click', x: 500 },
    { type: 'move', y: 300 },
    { type: 'drag', x: 100, y: 100, toX: 200 },
  ]) {
    const r = await actTool.execute({ actions: [badAction], waitSteadyAfter: false, observeAfter: false })
    assert.equal(r.ok, false, `srpgb_act must reject invalid action: ${JSON.stringify(badAction)}`)
  }
  assert.equal(mockNative.actions.length, 0)

  // 2) 直接调 executeActions 也必须拦截空 key 与缺坐标动作并返回 ok:false + haltedReason
  const directEmptyKey = await engine.executeActions({
    actions: [{ type: 'key', key: '' }],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(directEmptyKey.ok, false)
  assert.equal(directEmptyKey.executed[0]?.ok, false)
  assert.match(String(directEmptyKey.executed[0]?.error || ''), /empty_key_combo/)
  assert.match(directEmptyKey.haltedReason, /empty_key_combo/)

  // 3) 合法 key 动作同时透传 combo 与 key（trim 后）
  const okKey = await actTool.execute({
    actions: [{ type: 'key', key: '  F15  ' }],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(okKey.ok, true)
  assert.deepEqual(mockNative.actions[0], { action: 'key', combo: 'F15', key: 'F15' })
  const actionsBeforeFail = engine.state.totalActions

  // 4) 当 native.act 返回 { ok: false, error: '...' } 时，严禁虚报整批 ok:true，且立即中断后续步骤
  mockNative.act = async (payload) => {
    mockNative.actions.push(payload)
    return { ok: false, error: 'unsupported_key_combo: NotARealKey999' }
  }
  const failBatch = await engine.executeActions({
    actions: [{ type: 'key', key: 'NotARealKey999' }, { type: 'wait', ms: 10 }],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(failBatch.ok, false)
  assert.equal(failBatch.executed.length, 1, 'must halt immediately when native.act returns ok:false')
  assert.equal(failBatch.executed[0].ok, false)
  assert.equal(failBatch.executed[0].error, 'unsupported_key_combo: NotARealKey999')
  assert.match(failBatch.haltedReason, /unsupported_key_combo: NotARealKey999/)
  assert.equal(engine.state.totalActions, actionsBeforeFail, 'failed native.act must not increment totalActions')

  const failTool = await actTool.execute({
    actions: [{ type: 'key', key: 'NotARealKey999' }],
    waitSteadyAfter: false,
    observeAfter: false,
  })
  assert.equal(failTool.ok, false)
  assert.match(failTool.text, /unsupported_key_combo: NotARealKey999/)
  assert.match(failTool.text, /动作序列未完成/)

  await engine.dispose()
})

test('SRP-FIX-21: AgentBridge filters subagents (origin/parentSession) so voice & red-circle steer target main session', async () => {
  const subSteered = []
  const parentSubSteered = []
  const mainSteered = []

  const subAgent = {
    id: 'sub-worker-1',
    active: true,
    status: 'running',
    session: { header: { origin: 'subagent' } },
    async steer(m) { assertDshUserMessage(m); subSteered.push(m) },
  }
  const childAgent = {
    id: 'sub-child-2',
    active: true,
    status: 'running',
    session: { header: { origin: 'tool', parentSession: 'sess_main_0' } },
    async steer(m) { assertDshUserMessage(m); parentSubSteered.push(m) },
  }
  const mainAgent = {
    id: 'tui-main-0',
    active: false,
    status: 'idle',
    session: { header: { origin: 'tui' } },
    async steer(m) { assertDshUserMessage(m); mainSteered.push(m) },
  }

  // 1) agents.list() 中 subagent 排在前且处于 running，主会话排在后且处于 idle；currentInitiator 返回 subagent -> 必须精准命中 mainAgent
  const mockNative = new ActMockNative([{ ocrLines: [{ text: '棋盘', x: 500, y: 500, zone: 'board_3d' }] }])
  const engine = new SrpgbEngine({
    agents: {
      currentInitiator: () => subAgent,
      list: () => [subAgent, childAgent, mainAgent],
    },
  }, {
    native: mockNative,
    config: { steadyGate: false, ttsMuted: true },
  })

  mockNative.emit('overlay_annotated', { count: 1, interactive: false, annotations: [{ x: 320, y: 240 }] })
  await new Promise((r) => setTimeout(r, 20))
  await engine.handleVoiceText('优先集火红圈里的弓箭手', { provider: 'sensevoice-local', sttMs: 18 })

  assert.equal(subSteered.length, 0, 'subagent must never receive first-turn red-circle or voice steer')
  assert.equal(parentSubSteered.length, 0, 'child agent with parentSession must never receive steer')
  assert.equal(mainSteered.length >= 2, true, 'main session agent must receive both red-circle and voice steer')
  assert.equal(mainSteered.some((m) => m.content[0].text.includes('320,240')), true)
  assert.equal(mainSteered.some((m) => m.content[0].text.includes('优先集火红圈里的弓箭手')), true)

  // 2) 子 Agent 后续调用工具触发 captureAgent(subAgent) 时，不得覆盖已锁定的主会话
  assert.equal(engine.agentBridge.captureAgent(subAgent), false)
  assert.equal(engine.agentBridge.resolveMainAgent(), mainAgent)
  await engine.handleVoiceText('顺便捡金币', { provider: 'sensevoice-local', sttMs: 15 })
  assert.equal(subSteered.length, 0)
  assert.equal(mainSteered.some((m) => m.content[0].text.includes('顺便捡金币')), true)

  // 3) currentInitiator 返回非 subagent 主会话时直接采用；仅当列表全是 subagent 时才兜底
  const initSteered = []
  const initMain = {
    id: 'initiator-main',
    session: { header: { origin: 'tui' } },
    async steer(m) { assertDshUserMessage(m); initSteered.push(m) },
  }
  const initEngine = new SrpgbEngine({
    agents: { currentInitiator: () => initMain, list: () => [subAgent, mainAgent] },
  }, { native: new ActMockNative([]), config: { steadyGate: false, ttsMuted: true } })
  assert.equal(initEngine.agentBridge.resolveMainAgent(), initMain)
  await initEngine.agentBridge.steer('走主入口')
  assert.equal(initSteered.length, 1)

  const onlySubEngine = new SrpgbEngine({
    agents: { list: () => [subAgent] },
  }, { native: new ActMockNative([]), config: { steadyGate: false, ttsMuted: true } })
  assert.equal(onlySubEngine.agentBridge.resolveMainAgent(), subAgent)

  await engine.dispose()
  await initEngine.dispose()
  await onlySubEngine.dispose()
})
