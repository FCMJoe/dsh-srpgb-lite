import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, SrpgbEngine } from '../src/index.js'
import { buildDesktopPetPayload } from '../src/pet-hud-state.js'
import { ensureNativeBinary, NativeBridge } from '../src/native-bridge.js'
import { parseLocalVoiceShortcut } from '../src/voice.js'
import { encodePcm16ToWav } from '../src/voice-runtime.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(TEST_DIR, '..')
const TEST_TMP_ROOT = join(REPO_ROOT, '.local', 'test-tmp')
const RETIRED_ROOT = join(REPO_ROOT, '.local', 'retired')

function makeSandboxDir(prefix) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TEST_TMP_ROOT, prefix))
}

function retireSandboxDir(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return
  mkdirSync(RETIRED_ROOT, { recursive: true })
  renameSync(dirPath, join(RETIRED_ROOT, `${basename(dirPath)}-${Date.now()}`))
}

async function waitForStatus(bridge, predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await bridge.status()
    if (predicate(last)) return last
    await new Promise((r) => setTimeout(r, 40))
  }
  return last
}

function collectPayloadStrings(payload) {
  const out = []
  for (const k of ['title', 'body', 'detail', 'sub', 'badge']) {
    if (typeof payload?.[k] === 'string' && payload[k]) out.push(payload[k])
  }
  for (const list of [payload?.buttons, payload?.secondaryButtons]) {
    if (!Array.isArray(list)) continue
    for (const btn of list) {
      if (typeof btn?.label === 'string' && btn.label) out.push(btn.label)
    }
  }
  return out
}

function verifyGlyphsAndSanitizerOnWin10(sandboxDir, exePath, stringsToCheck) {
  const inputJson = join(sandboxDir, 'hud-strings.json')
  const dirtySamples = [
    '\uD83D\uDC33 霜港 \uD83C\uDF99\uFE0F 常开 \uD83D\uDD0A 播报 \u270F\uFE0F 画圈 \u26A0\uFE0F 警告',
    '\uD83D\uDC33 收到：旗手先攻18',
    '\u25CF 常开 \u25CB 关麦 \u25A0 急停 \u2713 批准 \u25B6 继续 \u2699 设置',
  ]
  writeFileSync(inputJson, JSON.stringify({ strings: stringsToCheck, dirty: dirtySamples }, null, 2) + '\n', 'utf8')
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    'Add-Type -AssemblyName PresentationCore',
    `$asm = [System.Reflection.Assembly]::LoadFrom('${exePath.replace(/'/g, "''")}')`,
    '$hudType = $asm.GetType("SrpgbNative.PetHudForm", $true)',
    '$flags = [System.Reflection.BindingFlags]::NonPublic -bor [System.Reflection.BindingFlags]::Static',
    '$sanitize = $hudType.GetMethod("SanitizeHudText", $flags)',
    'if (-not $sanitize) { throw "SanitizeHudText method not found" }',
    '$data = Get-Content -LiteralPath "' + inputJson.replace(/\\/g, '\\\\') + '" -Raw -Encoding UTF8 | ConvertFrom-Json',
    '$clean1 = [string]$sanitize.Invoke($null, @([string]$data.dirty[0]))',
    '$clean2 = [string]$sanitize.Invoke($null, @([string]$data.dirty[1]))',
    '$clean3 = [string]$sanitize.Invoke($null, @([string]$data.dirty[2]))',
    '$ff = New-Object System.Windows.Media.FontFamily("Microsoft YaHei UI")',
    '$gtReg = $null; $gtBold = $null',
    '$tfReg = New-Object System.Windows.Media.Typeface($ff, [System.Windows.FontStyles]::Normal, [System.Windows.FontWeights]::Normal, [System.Windows.FontStretches]::Normal)',
    '$tfBold = New-Object System.Windows.Media.Typeface($ff, [System.Windows.FontStyles]::Normal, [System.Windows.FontWeights]::Bold, [System.Windows.FontStretches]::Normal)',
    'if (-not $tfReg.TryGetGlyphTypeface([ref]$gtReg) -or -not $tfBold.TryGetGlyphTypeface([ref]$gtBold)) { throw "Microsoft YaHei UI GlyphTypeface unavailable" }',
    '$all = New-Object System.Collections.Generic.List[string]',
    'foreach ($s in $data.strings) { $all.Add([string]$s) }',
    '$all.Add($clean1); $all.Add($clean2); $all.Add($clean3)',
    '$issues = New-Object System.Collections.Generic.List[string]',
    'foreach ($str in $all) {',
    '  for ($i = 0; $i -lt $str.Length; $i++) {',
    '    $c = $str[$i]; $cp = [int]$c',
    '    if ([char]::IsSurrogate($c)) { $issues.Add("SURROGATE:U+" + $cp.ToString("X4") + ":" + $str); continue }',
    '    if ($cp -eq 0xFE0E -or $cp -eq 0xFE0F -or $cp -eq 0x200D -or $cp -eq 0x20E3 -or $cp -eq 0xFFFD) { $issues.Add("FORBIDDEN_CTRL:U+" + $cp.ToString("X4") + ":" + $str); continue }',
    '    if ([char]::IsWhiteSpace($c)) { continue }',
    '    $g1 = [uint16]0; $g2 = [uint16]0',
    '    $ok1 = $gtReg.CharacterToGlyphMap.TryGetValue($cp, [ref]$g1) -and ($g1 -gt 0)',
    '    $ok2 = $gtBold.CharacterToGlyphMap.TryGetValue($cp, [ref]$g2) -and ($g2 -gt 0)',
    '    if (-not $ok1 -or -not $ok2) { $issues.Add("MISSING_GLYPH:U+" + $cp.ToString("X4") + "(" + $c + "):" + $str) }',
    '  }',
    '}',
    '$probeIdx = [uint16]0',
    '$emojiHasGlyph = $gtReg.CharacterToGlyphMap.TryGetValue(0x26A0, [ref]$probeIdx)',
    '[Console]::Out.WriteLine((@{ clean1 = $clean1; clean2 = $clean2; clean3 = $clean3; checkedCount = $all.Count; issues = @($issues); probeWarnHasGlyph = $emojiHasGlyph } | ConvertTo-Json -Compress))',
  ].join('\n')
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  const res = spawnSync('pwsh', ['-NoProfile', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true })
  assert.equal(res.status, 0, `Win10 glyph verifier failed:\n${res.stdout}\n${res.stderr}`)
  return JSON.parse(String(res.stdout || '').trim())
}

test('SRP-PET-UX-23-1: zero missing glyphs in Win10 Microsoft YaHei UI across all HUD states + real C# SanitizeHudText', () => {
  const built = ensureNativeBinary()
  const sandbox = makeSandboxDir('srpgb-glyph-')
  try {
    const baseCfg = { petEnabled: true, micMode: 'always_on', pttKey: 'CapsLock', sttProvider: 'sensevoice-local', ttsMuted: false, ttsVoice: 'Huihui', hoverDelayMs: 70 }
    const baseUi = { awake: true, listening: true, speaking: false, transcribing: false, rms: 0.05, rmsPct: 45, threshold: 0.028, lastText: '', lastReply: '', lastSttMs: 0, lastError: '' }

    const scenarios = [
      { state: { status: 'idle' }, config: baseCfg, petUi: baseUi, expectBadge: '常开' },
      { state: { status: 'idle' }, config: baseCfg, petUi: { ...baseUi, speaking: true }, expectBadge: '听你说' },
      { state: { status: 'idle' }, config: baseCfg, petUi: { ...baseUi, transcribing: true }, expectBadge: '转写中' },
      { state: { status: 'idle' }, config: { ...baseCfg, micMode: 'ptt', ttsMuted: true }, petUi: baseUi, expectBadge: '按键' },
      { state: { status: 'idle' }, config: { ...baseCfg, micMode: 'ptt' }, petUi: { ...baseUi, speaking: true }, expectBadge: '听你说' },
      { state: { status: 'idle' }, config: { ...baseCfg, micMode: 'off', ttsMuted: true, sttProvider: 'deepseek-asr' }, petUi: baseUi, expectBadge: '关麦' },
      { state: { status: 'idle' }, config: baseCfg, petUi: { ...baseUi, lastText: '旗手先攻18', lastReply: '收到：旗手先攻18', lastSttMs: 36 }, annotateInteractive: true },
      { state: { status: 'idle' }, config: baseCfg, petUi: { ...baseUi, lastError: '离线识别准备中' }, userAnnotations: [{ x: 500, y: 500 }] },
      { state: { status: 'running', totalActions: 3, summary: '执行选牌与走位' }, config: baseCfg, petUi: baseUi, expectBadge: '执行中' },
      { state: { status: 'running', totalActions: 3 }, config: baseCfg, petUi: { ...baseUi, speaking: true }, expectBadge: '听你说' },
      { state: { status: 'paused_takeover' }, config: baseCfg, petUi: baseUi, expectBadge: '已挂起' },
      { state: { status: 'paused_takeover' }, config: baseCfg, petUi: { ...baseUi, speaking: true }, expectBadge: '听你说' },
      { state: { status: 'stopped', summary: '已彻底急停 (esc_abort)' }, config: baseCfg, petUi: baseUi, expectBadge: '已停' },
      {
        state: { status: 'awaiting_approval', pendingApproval: { category: 'frosthaven_burn_crisis', label: '烧牌抵消致死伤害', reason: '检测到烧牌抵伤弹窗，请确认烧牌或硬抗', matchedText: '焚烧手牌' } },
        config: baseCfg, petUi: baseUi, expectBadge: '烧牌?',
      },
      {
        state: { status: 'awaiting_approval', pendingApproval: { category: 'destructive', label: '高危确认', reason: '请确认高危点击', actionText: '确认删除' } },
        config: { ...baseCfg, micMode: 'off' }, petUi: baseUi, expectBadge: '待拍板',
      },
    ]

    const allStrings = ['按住说话键: CapsLock [点击改键]', '● 请按新键... (Esc取消)', '待命', '霜港战棋小鲸']

    for (const sc of scenarios) {
      const payload = buildDesktopPetPayload({
        state: sc.state, config: sc.config, petUi: sc.petUi,
        userAnnotations: sc.userAnnotations || [], annotateInteractive: Boolean(sc.annotateInteractive), capturingPttKey: false,
      })
      assert.equal(payload.visible, true)
      assert.equal(payload.forceExpand, false, `non-capturing HUD state must NEVER set forceExpand=true (badge=${payload.badge})`)
      if (sc.expectBadge) assert.equal(payload.badge, sc.expectBadge)
      allStrings.push(...collectPayloadStrings(payload))
    }

    const capPayload = buildDesktopPetPayload({ state: { status: 'idle' }, config: baseCfg, petUi: baseUi, capturingPttKey: true })
    assert.equal(capPayload.forceExpand, true, 'capturingPttKey=true must allow forceExpand=true')
    assert.deepEqual(buildDesktopPetPayload({ state: { status: 'running' }, config: { ...baseCfg, petEnabled: false }, petUi: baseUi }), { visible: false })

    for (const sample of ['急停', '挂起', '继续', '隐藏桌宠', '显示桌宠', '别烧，硬抗', '确认烧牌', '打左边那个怪']) {
      const parsed = parseLocalVoiceShortcut({
        text: sample,
        engineStatus: sample.includes('烧') ? 'awaiting_approval' : 'idle',
        pendingApproval: sample.includes('烧') ? { category: 'frosthaven_burn_crisis' } : null,
      })
      if (parsed.reply) allStrings.push(parsed.reply)
    }

    const check = verifyGlyphsAndSanitizerOnWin10(sandbox, built.exePath, allStrings)
    assert.equal(check.probeWarnHasGlyph, false, 'negative sanity check: U+26A0 must be absent in Microsoft YaHei UI')
    assert.equal(check.clean1, '霜港 常开 播报 画圈 警告')
    assert.equal(check.clean2, '收到：旗手先攻18')
    assert.equal(check.clean3.includes('√ 批准'), true)
    assert.equal(check.checkedCount > 40, true)
    assert.deepEqual(check.issues, [], `Win10 Microsoft YaHei UI missing/forbidden glyph found: ${check.issues.join(' ; ')}`)
  } finally {
    retireSandboxDir(sandbox)
  }
})

function sendPetWindowClick(pid, x, y, button = 'left') {
  const [downMsg, upMsg, downWp] = button === 'right' ? ['0x0204', '0x0205', '2'] : ['0x0201', '0x0202', '1']
  const lParam = ((y & 0xFFFF) << 16) | (x & 0xFFFF)
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    "$code = @'",
    'using System; using System.Runtime.InteropServices;',
    'public static class PetMsgHelper {',
    '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);',
    '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);',
    '  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);',
    '  public static long Click(uint tPid, uint dMsg, uint uMsg, int wp, int lp) {',
    '    IntPtr found = IntPtr.Zero;',
    '    EnumWindows((h, _) => { uint p; GetWindowThreadProcessId(h, out p); if (p == tPid && IsWindowVisible(h) && (GetWindowLong(h, -20) & 0x80000) != 0) { found = h; return false; } return true; }, IntPtr.Zero);',
    '    if (found == IntPtr.Zero) return 0;',
    '    PostMessage(found, dMsg, new IntPtr(wp), new IntPtr(lp)); PostMessage(found, uMsg, IntPtr.Zero, new IntPtr(lp));',
    '    return found.ToInt64(); } }',
    "'@",
    `Add-Type -TypeDefinition $code; Write-Output ([PetMsgHelper]::Click(${Number(pid)}, ${downMsg}, ${upMsg}, ${downWp}, ${lParam}))`,
  ].join('\n')
  const res = spawnSync('pwsh', ['-NoProfile', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true })
  assert.equal(res.status, 0, `sendPetWindowClick(${button}) failed: ${res.stderr || res.stdout}`)
  const hwnd = Number(String(res.stdout || '').trim())
  assert.equal(hwnd > 0, true, `failed to locate visible layered pet HWND for pid=${pid}`)
  return hwnd
}

test('SRP-PET-UX-23-2: real SrpgbNative.exe defaults to collapsed mini-pet and NEVER auto-expands across speech/transcribe/suspend/burn-crisis', async () => {
  const realBridge = new NativeBridge()
  const engine = new SrpgbEngine({}, {
    native: realBridge,
    config: { micMode: 'always_on', ttsMuted: true, steadyGate: false, showPetOnBoot: true, petEnabled: true },
  })
  try {
    await realBridge.ensureStarted()
    engine.updatePetUi({ awake: true, listening: true })

    const stInit = await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)
    assert.equal(stInit.petVisible, true)
    assert.equal(stInit.petCollapsed, true, 'pet MUST start collapsed')
    assert.equal(stInit.petBounds.width < 160 && stInit.petBounds.height < 160, true, `expected compact collapsed bounds, got ${JSON.stringify(stInit.petBounds)}`)

    const assertStillCollapsed = async (label) => {
      await new Promise((r) => setTimeout(r, 70))
      const st = await realBridge.status()
      assert.equal(st.petVisible, true, `${label}: pet must remain visible`)
      assert.equal(st.petCollapsed, true, `${label}: petCollapsed must stay true (zero auto-popup)`)
      assert.equal(st.petBounds.width < 160 && st.petBounds.height < 160, true, `${label}: auto-expanded! bounds=${JSON.stringify(st.petBounds)}`)
    }

    engine.updatePetUi({ speaking: true, rms: 0.14, rmsPct: 75 })
    await assertStillCollapsed('speaking')

    engine.updatePetUi({ speaking: false, transcribing: true })
    await assertStillCollapsed('transcribing')

    engine.updatePetUi({ transcribing: false, lastText: '你别用我的名字呀。', lastReply: '收到：「你别用我的名字呀。」', lastSttMs: 38 })
    await assertStillCollapsed('reply')

    await engine.suspend('ctrl_alt_a')
    await assertStillCollapsed('paused_takeover')

    engine.state.status = 'awaiting_approval'
    engine.state.pendingApproval = {
      category: 'frosthaven_burn_crisis',
      label: '烧牌抵消致死伤害',
      reason: '检测到受击烧牌弹窗，请拍板是否烧牌或硬抗',
      matchedText: '焚烧手牌',
    }
    engine._syncDesktopPet()
    const burnPayload = engine._buildDesktopPetPayload()
    assert.equal(burnPayload.badge, '烧牌?')
    assert.equal(burnPayload.tone, 'warn')
    assert.match(burnPayload.spritePath, /pet-ask\.png$/)
    assert.equal(burnPayload.forceExpand, false)
    await assertStillCollapsed('frosthaven_burn_crisis')

    // 真窗口消息回归：立绘中心左键绝不展开，右键展开大面板，再次右键收回折叠态
    const pid = realBridge.proc?.pid
    assert.equal(Number.isInteger(pid) && pid > 0, true)
    const stBeforeClick = await realBridge.status()
    sendPetWindowClick(pid, Math.floor(stBeforeClick.petBounds.width / 2), Math.floor(stBeforeClick.petBounds.height / 2), 'left')
    await assertStillCollapsed('left_click_no_expand')

    sendPetWindowClick(pid, Math.floor(stBeforeClick.petBounds.width / 2), Math.floor(stBeforeClick.petBounds.height / 2), 'right')
    const stExpanded = await waitForStatus(realBridge, (s) => s.petCollapsed === false && s.petBounds?.width > 300)
    assert.equal(stExpanded.petCollapsed, false, 'right-click MUST expand HUD panel')
    assert.equal(stExpanded.petBounds.width > 300, true, `expected expanded width > 300, got ${JSON.stringify(stExpanded.petBounds)}`)

    sendPetWindowClick(pid, Math.floor(stExpanded.petBounds.width / 2), 40, 'right')
    const stCollapsedAgain = await waitForStatus(realBridge, (s) => s.petCollapsed === true && s.petBounds?.width < 160)
    assert.equal(stCollapsedAgain.petCollapsed, true, 'second right-click MUST collapse HUD panel')
    assert.equal(stCollapsedAgain.petBounds.width < 160, true, `expected collapsed width < 160, got ${JSON.stringify(stCollapsedAgain.petBounds)}`)
  } finally {
    await engine.dispose()
  }
})

test('SRP-PET-UX-23-3: persistent petEnabled toggle (dismiss / Ctrl+Alt+P / srpgb_voice / voice shortcut) + zero always_on mic resurrection', async () => {
  const sandbox = makeSandboxDir('srpgb-pet-toggle-')
  const realBridge = new NativeBridge()
  const registeredTools = new Map()
  const steered = []
  const mockCtx = {
    tools: { register: (spec) => { registeredTools.set(spec.name, spec); return () => registeredTools.delete(spec.name) } },
    agents: {
      list: () => [{
        id: 'tui-main',
        async steer(msg) { steered.push(msg) },
        async cancel() {},
      }],
    },
  }

  const plugin = apply(mockCtx, {
    root: sandbox,
    native: realBridge,
    micMode: 'always_on',
    ttsMuted: true,
    steadyGate: false,
    autoBootNative: true,
    transcribeImpl: async () => ({ text: '隐藏桌宠期间也能听到我说话', provider: 'sensevoice-local', sttMs: 24 }),
  })

  try {
    await plugin.ready
    const { engine } = plugin
    const voiceTool = registeredTools.get('srpgb_voice')
    const controlTool = registeredTools.get('srpgb_control')
    assert.ok(voiceTool && controlTool)

    const stBoot = await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)
    assert.equal(stBoot.petVisible, true)
    assert.equal(stBoot.petCollapsed, true)

    // 1) 面板 × (dismiss) 持久化关闭桌宠，不篡改 listening
    realBridge.emit('pet_action', { action: 'dismiss' })
    const stDismiss = await waitForStatus(realBridge, (s) => s.petVisible === false)
    assert.equal(stDismiss.petVisible, false)
    assert.equal(engine.config.petEnabled, false)
    assert.equal(engine._petUi.listening, true, 'hiding pet MUST NOT disable mic listening flag')
    await new Promise((r) => setTimeout(r, 120))
    const savedHidden = JSON.parse(readFileSync(join(sandbox, 'config.json'), 'utf8'))
    assert.equal(savedHidden.petEnabled, false)

    // 2) 常开麦高频推送 RMS/speaking/transcribing + 真实语音转写 -> 桌宠绝不复活，同时语音正常 steer 主会话
    for (let i = 0; i < 4; i++) {
      engine.updatePetUi({ listening: true, speaking: true, rms: 0.12, rmsPct: 70, lastText: '测试不复活' })
      engine.updatePetUi({ listening: true, speaking: false, transcribing: true })
    }
    const sampleWav = encodePcm16ToWav(new Int16Array(3200), 16000)
    const tr = await engine.voiceRuntime.processWavBytes(sampleWav, { mode: 'always_on' })
    assert.equal(tr.ignored, false)
    assert.equal(steered.some((m) => m.content[0].text.includes('隐藏桌宠期间也能听到我说话')), true)

    await new Promise((r) => setTimeout(r, 90))
    const stStillHidden = await realBridge.status()
    assert.equal(stStillHidden.petVisible, false, 'always_on mic updates MUST NOT resurrect hidden pet')

    // 3) Ctrl+Alt+P (toggle_pet) 立即唤回折叠态小鲸鱼，再按一次隐藏
    realBridge.emit('toggle_pet', { hotkey: 'ctrl+alt+p', ts: Date.now() })
    const stReopen = await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)
    assert.equal(stReopen.petVisible, true)
    assert.equal(stReopen.petCollapsed, true)
    assert.equal(stReopen.petBounds.width < 160 && stReopen.petBounds.height < 160, true)
    assert.equal(engine.config.petEnabled, true)

    realBridge.emit('toggle_pet', { hotkey: 'ctrl+alt+p', ts: Date.now() })
    const stHideAgain = await waitForStatus(realBridge, (s) => s.petVisible === false)
    assert.equal(stHideAgain.petVisible, false)
    assert.equal(engine.config.petEnabled, false)

    // 4) srpgb_voice({ petVisible }) 工具显隐与 config.json 落盘 + srpgb_control(status) 提示 Ctrl+Alt+P
    const showToolRes = await voiceTool.execute({ petVisible: true })
    assert.equal(showToolRes.ok, true)
    assert.match(showToolRes.text, /Ctrl\+Alt\+P/)
    const stToolShow = await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)
    assert.equal(stToolShow.petVisible, true)
    assert.equal(stToolShow.petCollapsed, true)
    assert.equal(JSON.parse(readFileSync(join(sandbox, 'config.json'), 'utf8')).petEnabled, true)

    const hideToolRes = await voiceTool.execute({ petVisible: false })
    assert.equal(hideToolRes.ok, true)
    assert.match(hideToolRes.text, /Ctrl\+Alt\+P/)
    assert.equal((await waitForStatus(realBridge, (s) => s.petVisible === false)).petVisible, false)
    assert.equal(JSON.parse(readFileSync(join(sandbox, 'config.json'), 'utf8')).petEnabled, false)

    const ctrlStatus = await controlTool.execute({ action: 'status' })
    assert.equal(ctrlStatus.ok, true)
    assert.match(ctrlStatus.text, /Ctrl\+Alt\+P/)
    assert.match(ctrlStatus.text, /已隐藏/)

    // 5) 语音短口令“显示桌宠” / “隐藏桌宠”零延迟本地执行
    const vShow = await engine.handleVoiceText('显示桌宠', { provider: 'sensevoice-local', sttMs: 16 })
    assert.equal(vShow.intent, 'show_pet')
    assert.equal((await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)).petVisible, true)

    const vHide = await engine.handleVoiceText('隐藏桌宠！', { provider: 'sensevoice-local', sttMs: 15 })
    assert.equal(vHide.intent, 'hide_pet')
    assert.equal((await waitForStatus(realBridge, (s) => s.petVisible === false)).petVisible, false)
    assert.equal(engine.config.petEnabled, false)

    // 6) 冷启动 petEnabled:false + micMode:'off' 时，仅调 updateConfig({ petEnabled: true }) 也能立刻唤醒显示
    const coldEngine = new SrpgbEngine({}, { native: realBridge, config: { petEnabled: false, micMode: 'off', ttsMuted: true } })
    assert.equal(coldEngine._petUi.awake, false)
    coldEngine.updateConfig({ petEnabled: true })
    assert.equal(coldEngine._petUi.awake, true)
    assert.equal((await waitForStatus(realBridge, (s) => s.petVisible && s.petBounds?.width > 0)).petVisible, true)
    coldEngine.updateConfig({ petEnabled: false })
    assert.equal(coldEngine._petUi.awake, false)
    assert.equal((await waitForStatus(realBridge, (s) => s.petVisible === false)).petVisible, false)
  } finally {
    await plugin.dispose()
    retireSandboxDir(sandbox)
  }
})
