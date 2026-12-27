/**
 * tests/srpgb-ptt-combo.test.mjs —— SRP-PTT-COMBO-28 专项单测与真实 SrpgbNative 键鼠钩子注入实测
 *
 * 覆盖：
 *   1. normalizePttKey 单键兼容、修饰组合键规范化、纯多修饰键及保留/非法热键拦截（JS & C# 双端对齐）
 *   2. 真实 SrpgbNative 低级键盘钩子注入：Ctrl+Space 反序松键防卡麦、Ctrl+Alt 纯双修饰键按住与松开
 *   3. 真实 SrpgbNative 防撞车：Ctrl+Alt 按住后继续按 P（Ctrl+Alt+P）自动作废空收音（cancelled=true）且触发 toggle_pet，NativeVoiceRuntime 零转写
 *   4. 真实 SrpgbNative 无焦点录键：Ctrl+V、Ctrl+Alt 松手确认、RightAlt 单侧确认、冲突保留热键拦截与 Ctrl+Esc 取消不触发急停
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { NativeBridge, ensureNativeBinary, normalizePttKey } from '../src/native-bridge.js'
import { NativeVoiceRuntime } from '../src/voice-runtime.js'

const VK = {
  LSHIFT: 0xA0,
  RSHIFT: 0xA1,
  LCTRL: 0xA2,
  RCTRL: 0xA3,
  LALT: 0xA4,
  RALT: 0xA5,
  ESC: 0x1B,
  SPACE: 0x20,
  P: 0x50,
  V: 0x56,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(predicate, timeoutMs = 2500, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await sleep(stepMs)
  }
  return null
}

function startKeyInjector() {
  const psScript = [
    "$code = @'",
    'using System; using System.Runtime.InteropServices;',
    'public static class PttKeyInjector {',
    '  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }',
    '  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }',
    '  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }',
    '  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }',
    '  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inp, int sz);',
    '  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);',
    '  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);',
    '  public static void SendKey(ushort vk, bool down, bool ext) {',
    '    var arr = new INPUT[1];',
    '    arr[0].type = 1;',
    '    arr[0].u.ki.wVk = vk;',
    '    arr[0].u.ki.wScan = (ushort)MapVirtualKey(vk, 0);',
    '    arr[0].u.ki.dwFlags = (down ? 0u : 2u) | (ext ? 1u : 0u);',
    '    arr[0].u.ki.dwExtraInfo = IntPtr.Zero;',
    '    SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));',
    '  }',
    '  public static void ReleaseAll() {',
    '    ushort[] keys = { 0xA2, 0xA3, 0xA4, 0xA5, 0xA0, 0xA1, 0x20, 0x50, 0x56, 0x1B };',
    '    foreach (ushort vk in keys) {',
    '      if ((GetAsyncKeyState(vk) & 0x8000) != 0) {',
    '        bool ext = (vk == 0xA3 || vk == 0xA5 || vk == 0xA1);',
    '        SendKey(vk, false, ext);',
    '      }',
    '    }',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $code',
    '[Console]::WriteLine("INJ_READY"); [Console]::Out.Flush()',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  $line = $line.Trim()',
    '  if (-not $line) { continue }',
    '  if ($line -eq "quit") { break }',
    '  if ($line -eq "release_all") { [PttKeyInjector]::ReleaseAll(); [Console]::WriteLine("OK"); [Console]::Out.Flush(); continue }',
    '  if ($line.StartsWith("wait_solo ")) {',
    '    $sp = $line.Split(" "); $selfPid = [int]$sp[1]; $parentPid = [int]$sp[2]; $ownNat = [int]$sp[3]',
    '    $deadline = [DateTime]::UtcNow.AddSeconds(45)',
    '    while ([DateTime]::UtcNow -lt $deadline) {',
    '      $busy = @(Get-CimInstance Win32_Process -Filter "Name = \'node.exe\' OR Name LIKE \'SrpgbNative%\'" | Where-Object {',
    '        if ($_.Name -like "SrpgbNative*") { return ($_.ProcessId -ne $ownNat) }',
    '        if ($_.ProcessId -eq $selfPid -or $_.ProcessId -eq $parentPid) { return $false }',
    '        $cl = [string]$_.CommandLine',
    '        return ($cl -match "srpgb-(?:pet-hud-ux|native-ocr-voice|lite)\\.test\\.mjs" -and $cl -notmatch "--test\\b")',
    '      })',
    '      if ($busy.Count -eq 0) { break }',
    '      Start-Sleep -Milliseconds 250',
    '    }',
    '    [Console]::WriteLine("OK"); [Console]::Out.Flush(); continue',
    '  }',
    '  $parts = $line.Split(" ")',
    '  $down = ($parts[0] -eq "down")',
    '  $vk = [uint16][int]$parts[1]',
    '  $ext = ($parts.Length -ge 3 -and $parts[2] -eq "1")',
    '  [PttKeyInjector]::SendKey($vk, $down, $ext)',
    '  [Console]::WriteLine("OK"); [Console]::Out.Flush()',
    '}',
  ].join('\n')

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  const child = spawn('pwsh', ['-NoProfile', '-EncodedCommand', encoded], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  let buf = ''
  let errOut = ''
  const waiters = []
  child.stderr.on('data', (d) => { errOut += d })
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const next = waiters.shift()
      if (next) next.resolve(line)
    }
  })

  const nextLine = (timeoutMs = 8000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`injector timeout: ${errOut}`)), timeoutMs)
    waiters.push({
      resolve: (v) => { clearTimeout(t); resolve(v) },
    })
  })

  const ready = nextLine(20000).then((line) => {
    if (line !== 'INJ_READY') throw new Error(`unexpected injector ready line: ${line} (${errOut})`)
  })

  const sendLine = async (cmd, timeoutMs = 4000) => {
    const p = nextLine(timeoutMs)
    child.stdin.write(cmd + '\n', 'utf8')
    const res = await p
    assert.equal(res, 'OK', `injector command failed: ${cmd} -> ${res}`)
  }

  return {
    ready,
    down: (vk, ext = false) => sendLine(`down ${vk} ${ext ? 1 : 0}`),
    up: (vk, ext = false) => sendLine(`up ${vk} ${ext ? 1 : 0}`),
    releaseAll: () => sendLine('release_all'),
    waitSolo: (ownNativePid = 0) => sendLine(`wait_solo ${process.pid} ${process.ppid || 0} ${ownNativePid || 0}`, 50000),
    async close() {
      try { await sendLine('release_all') } catch { /* ignore */ }
      try { child.stdin.write('quit\n', 'utf8') } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } resolve() }, 500)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    },
  }
}

test('SRP-PTT-COMBO-28: normalizePttKey single compatibility, combo normalization & reserved hotkey rejection', () => {
  // 1) 单键向后兼容
  assert.deepEqual(normalizePttKey('CapsLock'), { ok: true, key: 'CapsLock' })
  assert.deepEqual(normalizePttKey('caps'), { ok: true, key: 'CapsLock' })
  assert.deepEqual(normalizePttKey('ralt'), { ok: true, key: 'RightAlt' })
  assert.deepEqual(normalizePttKey('alt'), { ok: true, key: 'LeftAlt' })
  assert.deepEqual(normalizePttKey('ctrl'), { ok: true, key: 'LeftCtrl' })
  assert.deepEqual(normalizePttKey('shift'), { ok: true, key: 'LeftShift' })
  assert.deepEqual(normalizePttKey('xbutton1'), { ok: true, key: 'MouseX1' })
  assert.deepEqual(normalizePttKey('mouse5'), { ok: true, key: 'MouseX2' })
  assert.deepEqual(normalizePttKey('`'), { ok: true, key: 'Oemtilde' })
  assert.deepEqual(normalizePttKey('d8'), { ok: true, key: '8' })

  // 2) 合法组合键与纯多修饰键规范化（固定顺序 Ctrl -> Alt -> Shift -> Trigger）
  assert.deepEqual(normalizePttKey('alt+ctrl'), { ok: true, key: 'Ctrl+Alt' })
  assert.deepEqual(normalizePttKey(' alt + ctrl '), { ok: true, key: 'Ctrl+Alt' })
  assert.deepEqual(normalizePttKey('shift + ctrl + mouse4'), { ok: true, key: 'Ctrl+Shift+MouseX1' })
  assert.deepEqual(normalizePttKey('Ctrl+Space'), { ok: true, key: 'Ctrl+Space' })
  assert.deepEqual(normalizePttKey('v + alt'), { ok: true, key: 'Alt+V' })
  assert.deepEqual(normalizePttKey('Ctrl+MouseX1'), { ok: true, key: 'Ctrl+MouseX1' })
  assert.deepEqual(normalizePttKey('Ctrl+Shift+F8'), { ok: true, key: 'Ctrl+Shift+F8' })
  assert.deepEqual(normalizePttKey('RightCtrl+Space'), { ok: true, key: 'RightCtrl+Space' })
  assert.deepEqual(normalizePttKey('Ctrl+Shift'), { ok: true, key: 'Ctrl+Shift' })
  assert.deepEqual(normalizePttKey('Alt+Shift'), { ok: true, key: 'Alt+Shift' })
  assert.deepEqual(normalizePttKey('shift+alt+ctrl'), { ok: true, key: 'Ctrl+Alt+Shift' })
  assert.deepEqual(normalizePttKey('ralt+lctrl'), { ok: true, key: 'LeftCtrl+RightAlt' })

  // 3) 保留冲突热键与非法组合硬拦截
  const rejected = [
    '',
    '   ',
    'UnknownKey999',
    'Esc',
    'Escape',
    'Ctrl+Esc',
    'Ctrl+Alt+A',
    'LeftCtrl+RightAlt+A',
    'alt+ctrl+a',
    'Ctrl+Alt+P',
    'rctrl+lalt+p',
    'shift+ctrl+space',
    'Ctrl+Shift+Space',
    'Alt+Tab',
    'RightAlt+Tab',
    'Alt+F4',
    'LeftAlt+F4',
    'Ctrl+Alt+Delete',
    'LCtrl+RAlt+Del',
    'A+B',
    'MouseX1+MouseX2',
    'Ctrl+A+B',
    'Ctrl+LeftCtrl',
    'Alt+RightAlt',
    'LeftShift+RightShift',
    'Ctrl+',
    '+Space',
    'Ctrl++Space',
  ]
  for (const bad of rejected) {
    const res = normalizePttKey(bad)
    assert.equal(res.ok, false, `expected rejected key "${bad}", got ${JSON.stringify(res)}`)
    assert.equal(typeof res.error, 'string')
    assert.equal(res.error.length > 0, true)
  }
})

test('SRP-PTT-COMBO-28: real SrpgbNative hold/release anti-stuck-mic, Ctrl+Alt chord cancellation & focus-free GUI capture', async () => {
  ensureNativeBinary()
  const bridge = new NativeBridge()
  const injector = startKeyInjector()

  const pttEvents = []
  const togglePetEvents = []
  const preemptEvents = []
  const setPttEvents = []

  bridge.on('ptt_state', (ev) => pttEvents.push(ev))
  bridge.on('toggle_pet', (ev) => togglePetEvents.push(ev))
  bridge.on('preempt', (ev) => preemptEvents.push(ev))
  bridge.on('set_ptt_key', (ev) => setPttEvents.push(ev))

  let transcribeCalls = 0
  const transcripts = []
  const voiceRuntime = new NativeVoiceRuntime({
    ctx: {},
    native: bridge,
    getConfig: () => ({ micMode: 'ptt', pttKey: bridge.pttKey, sttProvider: 'sensevoice-local', ttsMuted: true, ttsVoice: 'Huihui' }),
    transcribeImpl: async () => {
      transcribeCalls++
      return { text: '不应被触发', provider: 'mock', sttMs: 1 }
    },
    onTranscript: async (text) => { transcripts.push(text) },
  })

  try {
    await injector.ready
    await injector.waitSolo(0)
    await bridge.ensureStarted()
    await injector.releaseAll()
    await sleep(40)

    // C# set_ptt_key 对齐验证（合法组合通过、保留冲突拒绝）
    assert.equal((await bridge.setPttKey('alt+ctrl')).pttKey, 'Ctrl+Alt')
    assert.equal((await bridge.setPttKey('Ctrl+Alt+P')).ok, false)
    assert.equal((await bridge.setPttKey('shift+ctrl+space')).ok, false)
    assert.equal((await bridge.setPttKey('Alt+Tab')).ok, false)

    // ------------------------------------------------------------
    // 场景 A：Ctrl+Space（单按 Space 不触发；按住 Ctrl+Space 触发；先松 Ctrl 再松 Space 立即停麦且零重复）
    // ------------------------------------------------------------
    const bindCtrlSpace = await bridge.micConfig({ mode: 'ptt', pttKey: 'Ctrl+Space' })
    assert.equal(bindCtrlSpace.pttKey, 'Ctrl+Space')
    pttEvents.length = 0

    await injector.down(VK.SPACE)
    await sleep(30)
    await injector.up(VK.SPACE)
    await sleep(60)
    assert.equal(pttEvents.length, 0, 'single Space must not trigger Ctrl+Space PTT')

    await injector.down(VK.LCTRL)
    await sleep(30)
    await injector.down(VK.SPACE)
    const heldCtrlSpace = await waitFor(() => pttEvents.find((e) => e.held === true))
    assert.ok(heldCtrlSpace, 'Ctrl+Space down must emit ptt_state(held=true)')
    assert.equal(heldCtrlSpace.key, 'Ctrl+Space')

    // 反序松键：先松 LCtrl（保持 Space 未松），必须立即停麦
    await injector.up(VK.LCTRL)
    const relEarly = await waitFor(() => pttEvents.find((e) => e.held === false))
    assert.ok(relEarly, 'releasing Ctrl before Space must immediately stop PTT')
    assert.equal(relEarly.cancelled, false)

    // 随后松开 Space：不得重复发出第二次 ptt_state(held=false)
    await sleep(25)
    await injector.up(VK.SPACE)
    await sleep(80)
    assert.equal(pttEvents.filter((e) => e.held === false).length, 1, 'releasing Space after Ctrl must not emit duplicate stop')

    // ------------------------------------------------------------
    // 场景 B：纯双修饰键 Ctrl+Alt 正常按住与松开
    // ------------------------------------------------------------
    const bindCtrlAlt = await bridge.micConfig({ mode: 'ptt', pttKey: 'Ctrl+Alt' })
    assert.equal(bindCtrlAlt.pttKey, 'Ctrl+Alt')
    pttEvents.length = 0

    await injector.down(VK.LCTRL)
    await sleep(30)
    await injector.down(VK.LALT)
    const heldCtrlAlt = await waitFor(() => pttEvents.find((e) => e.held === true))
    assert.ok(heldCtrlAlt, 'Ctrl+Alt down must emit ptt_state(held=true)')
    assert.equal(heldCtrlAlt.key, 'Ctrl+Alt')

    await injector.up(VK.LALT)
    const relCtrlAlt = await waitFor(() => pttEvents.find((e) => e.held === false))
    assert.ok(relCtrlAlt, 'releasing Alt must stop Ctrl+Alt PTT')
    assert.equal(relCtrlAlt.cancelled, false)
    await sleep(25)
    await injector.up(VK.LCTRL)
    await sleep(60)
    assert.equal(pttEvents.filter((e) => e.held === false).length, 1)

    // ------------------------------------------------------------
    // 场景 C：绑定 Ctrl+Alt 时按 Ctrl+Alt+P 防撞车（cancelled=true + toggle_pet + 零转写）
    // ------------------------------------------------------------
    pttEvents.length = 0
    togglePetEvents.length = 0
    transcribeCalls = 0
    transcripts.length = 0

    await injector.down(VK.LCTRL)
    await sleep(30)
    await injector.down(VK.LALT)
    assert.ok(await waitFor(() => pttEvents.find((e) => e.held === true)), 'Ctrl+Alt tentative hold must start')

    // 注入足量合成 PCM 帧，证明若未作废一定会触发 flushPttUtterance -> transcribeImpl
    const fakePcm = Buffer.alloc(4096, 12)
    bridge.emit('mic_pcm', { pcmBase64: fakePcm.toString('base64'), rms: 0.05, rmsPct: 50, mode: 'ptt' })
    assert.equal(voiceRuntime.pttFrames.length > 0, true, 'voiceRuntime should buffer frames while held')

    await injector.down(VK.P)
    const cancelledEv = await waitFor(() => pttEvents.find((e) => e.held === false && e.cancelled === true))
    const petEv = await waitFor(() => togglePetEvents.find((e) => e.hotkey === 'ctrl+alt+p'))
    assert.ok(cancelledEv, 'continuing Ctrl+Alt with P must emit ptt_state(held=false, cancelled=true)')
    assert.equal(cancelledEv.reason, 'chord_continuation')
    assert.ok(petEv, 'Ctrl+Alt+P must still trigger toggle_pet event')

    await sleep(25)
    await injector.up(VK.P)
    await sleep(25)
    await injector.up(VK.LALT)
    await sleep(25)
    await injector.up(VK.LCTRL)
    await sleep(100)

    assert.equal(voiceRuntime.pttFrames.length, 0, 'cancelled ptt_state must clear pttFrames')
    assert.equal(transcribeCalls, 0, 'cancelled ptt_state must NOT invoke STT transcription')
    assert.equal(transcripts.length, 0, 'cancelled ptt_state must NOT emit transcript callback')

    // ------------------------------------------------------------
    // 场景 D：无焦点 GUI 录键实测（Ctrl+V / Ctrl+Alt / RightAlt / 冲突拦截 + Ctrl+Esc 取消）
    // ------------------------------------------------------------
    await bridge.micConfig({ mode: 'off' })

    // D1: Ctrl+V
    setPttEvents.length = 0
    await bridge.setPttKey(undefined, { capturing: true })
    await injector.down(VK.LCTRL)
    await sleep(30)
    await injector.down(VK.V)
    const capCtrlV = await waitFor(() => setPttEvents.find((e) => e.pttKey === 'Ctrl+V'))
    assert.ok(capCtrlV, 'capture Ctrl+V must emit set_ptt_key(Ctrl+V)')
    await sleep(25)
    await injector.up(VK.V)
    await sleep(25)
    await injector.up(VK.LCTRL)
    await sleep(40)
    assert.equal((await bridge.status()).pttKey, 'Ctrl+V')

    // D2: Ctrl+Alt（纯双修饰键松手确认）
    setPttEvents.length = 0
    await bridge.setPttKey(undefined, { capturing: true })
    await injector.down(VK.LCTRL)
    await sleep(30)
    await injector.down(VK.LALT)
    await sleep(30)
    await injector.up(VK.LALT)
    await sleep(30)
    await injector.up(VK.LCTRL)
    const capCtrlAlt = await waitFor(() => setPttEvents.find((e) => e.pttKey === 'Ctrl+Alt'))
    assert.ok(capCtrlAlt, 'capture Ctrl+Alt release must emit set_ptt_key(Ctrl+Alt)')
    assert.equal((await bridge.status()).pttKey, 'Ctrl+Alt')

    // D3: RightAlt（单修饰键松手确认，保留左右侧区分）
    setPttEvents.length = 0
    await bridge.setPttKey(undefined, { capturing: true })
    await injector.down(VK.RALT, true)
    await sleep(30)
    await injector.up(VK.RALT, true)
    const capRightAlt = await waitFor(() => setPttEvents.find((e) => e.pttKey === 'RightAlt'))
    assert.ok(capRightAlt, 'capture RightAlt release must emit set_ptt_key(RightAlt)')
    assert.equal((await bridge.status()).pttKey, 'RightAlt')

    // D4: 录键态按冲突热键 Ctrl+Alt+P 必须留在录键态、不误绑也不触发 toggle_pet；再按 Ctrl+Esc 取消录键、保持 RightAlt 且不触发 esc_abort
    setPttEvents.length = 0
    togglePetEvents.length = 0
    preemptEvents.length = 0
    await bridge.setPttKey(undefined, { capturing: true })

    await injector.down(VK.LCTRL)
    await sleep(25)
    await injector.down(VK.LALT)
    await sleep(25)
    await injector.down(VK.P)
    await sleep(25)
    await injector.up(VK.P)
    await sleep(25)
    await injector.up(VK.LALT)
    await sleep(25)
    await injector.up(VK.LCTRL)
    await sleep(60)
    assert.equal((await bridge.status()).capturingPttKey, true, 'conflicting Ctrl+Alt+P during capture must stay in capture mode')
    assert.equal(setPttEvents.length, 0, 'releasing modifiers after conflicting chord must not bind Ctrl+Alt')
    assert.equal(togglePetEvents.length, 0, 'conflicting Ctrl+Alt+P during capture must not fire toggle_pet')

    await injector.down(VK.LCTRL)
    await sleep(25)
    await injector.down(VK.ESC)
    await sleep(25)
    await injector.up(VK.ESC)
    await sleep(25)
    await injector.up(VK.LCTRL)
    await sleep(80)
    const afterEsc = await bridge.status()
    assert.equal(afterEsc.capturingPttKey, false, 'Ctrl+Esc during capture must exit capture mode')
    assert.equal(afterEsc.pttKey, 'RightAlt', 'Ctrl+Esc cancel must preserve previous pttKey')
    assert.equal(preemptEvents.some((e) => e.reason === 'esc_abort'), false, 'Ctrl+Esc cancel must NOT trigger esc_abort')
  } finally {
    await injector.close()
    await voiceRuntime.dispose().catch(() => {})
    await bridge.dispose().catch(() => {})
  }
})
