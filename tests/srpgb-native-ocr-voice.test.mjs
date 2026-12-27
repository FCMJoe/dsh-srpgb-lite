import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, SrpgbEngine } from '../src/index.js'
import { DEFAULT_PTT_KEY, NativeBridge, ensureNativeBinary, normalizePttKey } from '../src/native-bridge.js'
import { waitForSteady2dBoard } from '../src/steady-gate.js'
import { encodePcm16ToWav, wrapPcm16BytesToWav } from '../src/voice-runtime.js'
import { isSelfEchoTranscript } from '../src/voice-duplex.js'
import { disposeCustomSenseVoiceProvider, getVoiceStatus, prepareLocalSenseVoice, resolveDefaultSenseVoiceModelPath, transcribeWav } from '../src/voice.js'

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

class VoiceMockNative extends EventEmitter {
  constructor() {
    super()
    this.platform = 'win32'; this.supportsNativePet = true
    this.micState = { mode: 'off', handleOpen: false, pttKey: 'CapsLock' }
    this.ttsCalls = []; this.disposed = false
  }
  async micConfig({ mode = 'off', pttKey = 'CapsLock' } = {}) { this.micState = { mode, handleOpen: mode !== 'off', pttKey }; return { ok: true, ...this.micState } }
  async setPttKey(pttKey) { if (pttKey) this.micState.pttKey = pttKey; return { ok: true, pttKey: this.micState.pttKey } }
  async petUpdate() { return { ok: true } }
  async petHide() { return { ok: true } }
  async ttsSpeak({ text, voice, dryRun }) { this.ttsCalls.push({ kind: 'onecore', text, voice, dryRun }); return { ok: true, voice, wavBytes: 12000 } }
  async ttsPlayWav({ wavBase64, voice, dryRun }) {
    const raw = Buffer.from(wavBase64, 'base64')
    this.ttsCalls.push({ kind: 'wav', bytes: raw.length, wavBuf: raw, voice, dryRun })
    return { ok: true, voice }
  }
  async ttsStop() { return { ok: true } }
  async dispose() { this.disposed = true }
}

function createStrictDshTtsService({ delayMs = 0 } = {}) {
  const providerInfo = {
    id: 'deepseek', name: 'DeepSeek', location: 'cloud',
    audio: { encoding: 'pcm-s16le', sampleRate: 24000 }, maxCharacters: 5000, voices: ['stella', 'tide'],
  }
  const calls = []
  return {
    calls,
    resolve(request) {
      assert.equal(typeof request?.text, 'string')
      assert.equal(providerInfo.voices.includes(request.voice), true, `unsupported voice: ${request.voice}`)
      const spec = { provider: { info: providerInfo }, text: request.text, voice: request.voice }
      calls.push({ method: 'resolve', voice: request.voice, text: request.text })
      return spec
    },
    synthesize(spec, signal) {
      assert.ok(signal && typeof signal.throwIfAborted === 'function', 'synthesize must receive real AbortSignal')
      signal.throwIfAborted()
      calls.push({ method: 'synthesize', voice: spec.voice, providerId: spec.provider.info.id })
      async function* pcmChunks() {
        const chunk1 = new Uint8Array(960)
        const chunk2 = new Uint8Array(960)
        for (let i = 0; i < 480; i++) {
          const sample = Math.round(Math.sin(i * 0.2) * 8000)
          chunk1[i * 2] = sample & 0xff
          chunk1[i * 2 + 1] = (sample >> 8) & 0xff
          chunk2[i * 2] = sample & 0xff
          chunk2[i * 2 + 1] = (sample >> 8) & 0xff
        }
        if (delayMs > 0) {
          await new Promise((resolve, reject) => {
            const onAbort = () => { clearTimeout(t); reject(signal.reason || new Error('aborted')) }
            const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, delayMs)
            signal.addEventListener('abort', onAbort, { once: true })
          })
        }
        signal.throwIfAborted()
        yield chunk1
        signal.throwIfAborted()
        yield chunk2
      }
      return pcmChunks()
    },
  }
}

function compareJpegRegionPixels(sandboxDir, jpegABase64, jpegBBase64, rect) {
  const pathA = join(sandboxDir, 'cap-a.jpg')
  const pathB = join(sandboxDir, 'cap-b.jpg')
  writeFileSync(pathA, Buffer.from(jpegABase64, 'base64'))
  writeFileSync(pathB, Buffer.from(jpegBBase64, 'base64'))
  const psScript = [
    'Add-Type -AssemblyName System.Drawing',
    `$a = [System.Drawing.Bitmap]::new('${pathA.replace(/'/g, "''")}')`,
    `$b = [System.Drawing.Bitmap]::new('${pathB.replace(/'/g, "''")}')`,
    'try {',
    `  $x1 = [Math]::Max(0, [Math]::Min($a.Width - 1, ${rect.x1}))`,
    `  $y1 = [Math]::Max(0, [Math]::Min($a.Height - 1, ${rect.y1}))`,
    `  $x2 = [Math]::Max($x1 + 1, [Math]::Min($a.Width, ${rect.x2}))`,
    `  $y2 = [Math]::Max($y1 + 1, [Math]::Min($a.Height, ${rect.y2}))`,
    '  $total = 0; $diffPx = 0; $sumDelta = 0.0',
    '  for ($y = $y1; $y -lt $y2; $y++) {',
    '    for ($x = $x1; $x -lt $x2; $x++) {',
    '      $ca = $a.GetPixel($x, $y); $cb = $b.GetPixel($x, $y)',
    '      $d = [Math]::Abs([int]$ca.R - [int]$cb.R) + [Math]::Abs([int]$ca.G - [int]$cb.G) + [Math]::Abs([int]$ca.B - [int]$cb.B)',
    '      $sumDelta += $d; $total++',
    '      if ($d -gt 36) { $diffPx++ }',
    '    }',
    '  }',
    '  $ratio = if ($total -gt 0) { $diffPx / $total } else { 1.0 }',
    '  $mean = if ($total -gt 0) { $sumDelta / (3.0 * $total) } else { 255.0 }',
    '  Write-Output (@{ total = $total; diffPx = $diffPx; diffRatio = [Math]::Round($ratio, 5); meanAbsDiff = [Math]::Round($mean, 3) } | ConvertTo-Json -Compress)',
    '} finally { $a.Dispose(); $b.Dispose() }',
  ].join('\n')
  const res = spawnSync('pwsh', ['-NoProfile', '-Command', psScript], { encoding: 'utf8', windowsHide: true })
  assert.equal(res.status, 0, `pixel compare pwsh failed: ${res.stderr}`)
  return JSON.parse(String(res.stdout || '').trim())
}

function startRealKeyProbe(targetVk = 0x7E, extraTag = 0x534B5944, timeoutMs = 6000) {
  const psScript = [
    "$code = @'",
    'using System; using System.Runtime.InteropServices; using System.Threading;',
    'public static class KeyProbe {',
    '  public delegate IntPtr HookProc(int n, IntPtr w, IntPtr l);',
    '  [StructLayout(LayoutKind.Sequential)] public struct KBD { public uint vk, sc, fl, tm; public IntPtr ex; }',
    '  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr h; public uint m; public IntPtr w, l; public uint t; public int x, y; }',
    '  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr m, uint t);',
    '  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);',
    '  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);',
    '  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr hw, uint a, uint b);',
    '  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint t, uint m, IntPtr w, IntPtr l);',
    '  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);',
    '  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();',
    '  static uint _vk, _tid; static long _tag; static int _down, _up; static HookProc _proc;',
    '  static IntPtr Cb(int n, IntPtr w, IntPtr l) {',
    '    if (n >= 0) { var k = (KBD)Marshal.PtrToStructure(l, typeof(KBD));',
    '      if (k.vk == _vk && k.ex.ToInt64() == _tag) { int m = w.ToInt32();',
    '        if (m == 0x0100 || m == 0x0104) _down++; else if (m == 0x0101 || m == 0x0105) _up++;',
    '        if (_down > 0 && _up > 0) PostThreadMessage(_tid, 0x0012, IntPtr.Zero, IntPtr.Zero); return new IntPtr(1); } }',
    '    return CallNextHookEx(IntPtr.Zero, n, w, l); }',
    '  public static string Run(uint vk, long tag, int ms) {',
    '    _vk = vk; _tag = tag; _tid = GetCurrentThreadId(); _down = 0; _up = 0; _proc = Cb;',
    '    IntPtr h = SetWindowsHookEx(13, _proc, GetModuleHandle(null), 0);',
    '    if (h == IntPtr.Zero) return "{\\"ok\\":false,\\"error\\":\\"hook_failed\\"}";',
    '    var tm = new Timer(_ => PostThreadMessage(_tid, 0x0012, IntPtr.Zero, IntPtr.Zero), null, ms, Timeout.Infinite);',
    '    Console.WriteLine("PROBE_READY"); Console.Out.Flush(); MSG msg; while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {}',
    '    tm.Dispose(); UnhookWindowsHookEx(h);',
    '    return "{\\"ok\\":true,\\"vk\\":" + vk + ",\\"extraTag\\":" + tag + ",\\"down\\":" + _down + ",\\"up\\":" + _up + "}"; } }',
    "'@",
    'Add-Type -TypeDefinition $code',
    `[Console]::WriteLine("PROBE_RESULT=" + [KeyProbe]::Run(${targetVk}, ${extraTag}, ${timeoutMs}))`,
  ].join('\n')
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  const child = spawn('pwsh', ['-NoProfile', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = ''
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => { err += d })
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`key probe ready timeout: ${err}`)), 8000)
    child.stdout.on('data', (d) => { out += d; if (out.includes('PROBE_READY')) { clearTimeout(t); resolve() } })
    child.once('close', (c) => { if (!out.includes('PROBE_READY')) { clearTimeout(t); reject(new Error(`key probe exited (${c}): ${err || out}`)) } })
  })
  const result = new Promise((resolve, reject) => {
    child.once('close', (c) => {
      const m = out.match(/PROBE_RESULT=(\{[^\r\n]*\})/)
      if (m) resolve(JSON.parse(m[1])); else reject(new Error(`key probe missing result (${c}): ${err || out}`))
    })
  })
  result.catch(() => {})
  return { ready, result, kill: () => { try { child.kill('SIGKILL') } catch {} } }
}

function startStaticBackdrop(abovePid = 0, timeoutMs = 15000) {
  const pidNum = Number(abovePid) || 0
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    '$refs = @([System.Windows.Forms.Form],[System.Drawing.Color],[System.Drawing.Rectangle],[System.ComponentModel.Component]) | ForEach-Object { $_.Assembly.Location } | Select-Object -Unique',
    "$code = @'",
    'using System; using System.Drawing; using System.Runtime.InteropServices; using System.Windows.Forms;',
    'public sealed class StaticBackdrop : Form {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr h); [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);',
    '  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);',
    '  public StaticBackdrop() { FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual; BackColor = Color.FromArgb(30, 41, 59); Bounds = Screen.PrimaryScreen.Bounds; }',
    '  protected override bool ShowWithoutActivation { get { return true; } }',
    '  protected override CreateParams CreateParams { get { var cp = base.CreateParams; cp.ExStyle |= 0x00000008 | 0x00000020 | 0x00000080 | 0x08000000; return cp; } }',
    '  public static void BehindTopMost(IntPtr bd, uint pid) { IntPtr last = IntPtr.Zero; for (IntPtr h = GetTopWindow(IntPtr.Zero); h != IntPtr.Zero; h = GetWindow(h, 2)) { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && h != bd && (GetWindowLong(h, -20) & 8) != 0) last = h; } if (last != IntPtr.Zero) SetWindowPos(bd, last, 0, 0, 0, 0, 0x0013); } }',
    "'@",
    `Add-Type -ReferencedAssemblies $refs -TypeDefinition $code; try { [void][StaticBackdrop]::SetProcessDPIAware() } catch {}; $initFg = [StaticBackdrop]::GetForegroundWindow().ToInt64().ToString(); $f = [StaticBackdrop]::new(); $f.Show(); if (${pidNum} -gt 0) { [StaticBackdrop]::BehindTopMost($f.Handle, ${pidNum}) }; $f.Refresh()`,
    `[Console]::WriteLine("BACKDROP_READY=" + (@{ hwnd = $f.Handle.ToInt64().ToString(); pid = $PID; initFg = $initFg; afterFg = [StaticBackdrop]::GetForegroundWindow().ToInt64().ToString() } | ConvertTo-Json -Compress)); [Console]::Out.Flush(); $tm = [System.Windows.Forms.Timer]::new(); $tm.Interval = ${timeoutMs}; $tm.Add_Tick({ $tm.Stop(); $f.Close(); [System.Windows.Forms.Application]::ExitThread() }); $tm.Start(); [System.Windows.Forms.Application]::Run()`,
  ].join('\n')
  const child = spawn('pwsh', ['-NoProfile', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = ''
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { err += d })
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`backdrop ready timeout: ${err || out}`)), 8000)
    child.stdout.on('data', (d) => { out += d; const m = out.match(/BACKDROP_READY=(\{[^\r\n]*\})/); if (m) { clearTimeout(t); resolve(JSON.parse(m[1])) } })
    child.once('close', (c) => { if (!out.includes('BACKDROP_READY=')) { clearTimeout(t); reject(new Error(`backdrop exited (${c}): ${err || out}`)) } })
  })
  return { ready, kill: () => { try { child.kill('SIGKILL') } catch {} } }
}

test('S-03: 2D UI steady-state gate (0 wasted animation frames) + real csc.exe multi-file Win10 OCR/OneCore/CapsLock PTT', async () => {
  const animHashes = [
    { hash: '1111111111111111', boardHash: '1111111111111111', ui2dHash: 'aaaa0000aaaa0000' },
    { hash: 'eeee2222eeee2222', boardHash: 'eeee2222eeee2222', ui2dHash: 'aaaa0000aaaa0000' },
    { hash: '3333cccc3333cccc', boardHash: '3333cccc3333cccc', ui2dHash: 'aaaa0000aaaa0000' },
    { hash: 'ffff0000ffff0000', boardHash: 'ffff0000ffff0000', ui2dHash: 'aaaa0000aaaa0000' },
    { hash: '0000ffff0000ffff', boardHash: '0000ffff0000ffff', ui2dHash: 'aaaa0000aaaa0000' },
    { hash: '5555aaaa5555aaaa', boardHash: '5555aaaa5555aaaa', ui2dHash: 'bbbb1111bbbb1111' },
    { hash: '9999666699996666', boardHash: '9999666699996666', ui2dHash: 'cccc7777cccc7777' },
    { hash: '9999666699996666', boardHash: '9999666699996666', ui2dHash: 'cccc7777cccc7777' },
    { hash: '9999666699996666', boardHash: '9999666699996666', ui2dHash: 'cccc7777cccc7777' },
  ]
  let pollIdx = 0
  let captureCount = 0
  const gateRes = await waitForSteady2dBoard({
    native: {
      async fastHash() {
        const cur = animHashes[Math.min(pollIdx++, animHashes.length - 1)]
        return { ok: true, hash: cur.hash, boardHash: cur.boardHash, ui2dHash: cur.ui2dHash }
      },
    },
    captureFn: async () => { captureCount++; return { ok: true, hash: '9999666699996666' } },
    cfg: { postActionSettleMs: 5, steadyPollIntervalMs: 5, requiredSteadyPolls: 2 },
    prevHash: '0000000000000000',
    prevBoardHash: '0000000000000000',
    prevUi2dHash: 'aaaa0000aaaa0000',
  })
  assert.equal(captureCount, 1, 'must capture only 1 final frame after 3D animation settles')
  assert.equal(gateRes.settled, true)
  assert.equal(gateRes.suppressedFrames >= 6, true)

  // 真机多文件联编并实测 Win10 离线 OCR、OneCore TTS、默认 CapsLock 与 set_ptt_key 协议
  const built = ensureNativeBinary({ force: true })
  assert.equal(built.sourceCount >= 16, true, `expected >=16 C# modules compiled, got ${built.sourceCount}`)
  const realBridge = new NativeBridge()
  assert.equal(realBridge.pttKey, DEFAULT_PTT_KEY)
  try {
    const ready = await realBridge.ensureStarted()
    assert.equal(ready.nativeOcr, true)
    assert.equal(ready.pttKey, 'CapsLock')
    assert.equal(ready.pttVk, 0x14)
    assert.equal(ready.capturingPttKey, false)

    const ocrOut = await realBridge.ocr({ sampleText: '攻击 4 先攻 18 确认' })
    assert.equal(ocrOut.ok, true)
    assert.equal(ocrOut.ocrLines.length >= 1, true)
    assert.match(ocrOut.ocrLines.map((l) => l.text).join(' '), /18|确认|攻击/)
    assert.equal(ocrOut.ocrLines[0].x >= 0 && ocrOut.ocrLines[0].x <= 1000, true)

    const ttsOut = await realBridge.ttsSpeak({ text: '旗手先攻十八', voice: 'Huihui', dryRun: true })
    assert.equal(ttsOut.ok, true)
    assert.equal(ttsOut.wavBytes > 44, true)

    const m1 = await realBridge.setPttKey('MouseX1')
    assert.equal(m1.ok, true)
    assert.equal(m1.pttKey, 'MouseX1')
    assert.equal(m1.isMouseSideButton, true)

    const rAlt = await realBridge.setPttKey('RightAlt')
    assert.equal(rAlt.ok, true)
    assert.equal(rAlt.pttKey, 'RightAlt')

    const bad = await realBridge.setPttKey('UnsupportedKey999')
    assert.equal(bad.ok, false)

    // V3: mic_config 同时携带 mode:'always_on' 与非法 pttKey 时，保留既有合法 pttKey 且照常打开收音档并附带 pttKeyWarning
    const keepMic = await realBridge.micConfig({ mode: 'always_on', pttKey: 'BadPttKey999' })
    assert.equal(keepMic.pttKey, 'RightAlt', 'invalid pttKey in mic_config must not overwrite valid pttKey')
    assert.equal(keepMic.micMode, 'always_on', 'invalid pttKey must not abort always_on mic configuration')
    assert.match(String(keepMic.pttKeyWarning || ''), /unsupported_ptt_key/)

    // V4: C# 录键状态唯一真相源 + ptt_capture_changed 事件通知 + petUpdate 绝不覆盖 capturingPttKey/pttKey
    const captureEvents = []
    realBridge.on('ptt_capture_changed', (ev) => captureEvents.push(ev))

    const capOn = await realBridge.setVoiceState({ capturingPttKey: true })
    assert.equal(capOn.capturingPttKey, true)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(captureEvents.some((e) => e.capturingPttKey === true), true, 'must emit ptt_capture_changed(true)')

    // V4b: 开启录键后高频 petUpdate(capturingPttKey: false, rmsPct: 55) 绝不能冲掉 C# 录键态
    const petDuringCap = await realBridge.petUpdate({
      visible: true, title: 'V4bTest', body: 'RMS refresh', showRms: true, rmsPct: 55, pttKey: 'CapsLock', capturingPttKey: false, buttons: [],
    })
    assert.equal(petDuringCap.capturingPttKey, true, 'petUpdate must NOT overwrite capturingPttKey=true')
    assert.equal(petDuringCap.pttKey, 'RightAlt', 'petUpdate must NOT overwrite pttKey')

    // V4a: C# 取消录键态后发出 ptt_capture_changed(false)，旧 JS 状态发 petUpdate(capturingPttKey: true) 绝不能复活录键态
    const capOff = await realBridge.setVoiceState({ capturingPttKey: false })
    assert.equal(capOff.capturingPttKey, false)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(captureEvents.some((e) => e.capturingPttKey === false), true, 'must emit ptt_capture_changed(false)')

    const petAfterCancel = await realBridge.petUpdate({ visible: true, title: 'V4aTest', body: 'Stale JS refresh', capturingPttKey: true, buttons: [] })
    assert.equal(petAfterCancel.capturingPttKey, false, 'stale petUpdate must NOT revive capturingPttKey after cancel')

    const backCaps = await realBridge.setPttKey('CapsLock')
    assert.equal(backCaps.ok, true)
    assert.equal(backCaps.pttKey, 'CapsLock')
    assert.equal(backCaps.capturingPttKey, false)

    // V1 (S-02): 真实像素级 Win10 WS_EX_LAYERED 桌宠截屏隐形回归测试（纯色静态挡板抗背景滚动 + 零焦点抢占 + 零桌宠残留 + fastHash 抗呼吸条扰动）
    const cloakSandbox = makeSandboxDir('srpgb-v1-cloak-')
    await realBridge.petHide()
    const backdrop = startStaticBackdrop(realBridge.proc?.pid || 0, 15000)
    try {
      const bdInfo = await backdrop.ready
      if (bdInfo.initFg !== '0' && bdInfo.afterFg !== '0') assert.notEqual(bdInfo.afterFg, bdInfo.hwnd, 'backdrop Show() must not steal focus')
      const assertNoFocusSteal = (cap, label) => {
        const fg = cap.foreground || {}
        assert.doesNotMatch(String(fg.process || ''), /^SrpgbNative/i, `${label}: SrpgbNative must not steal focus`)
        if (realBridge.proc?.pid) assert.notEqual(Number(fg.pid || 0), realBridge.proc.pid, `${label}: SrpgbNative pid must not be foreground`)
        if (String(fg.handle || '0') !== '0') assert.equal(String(fg.handle) !== bdInfo.hwnd && Number(fg.pid || 0) !== bdInfo.pid, true, `${label}: backdrop must not steal focus`)
      }
      await new Promise((r) => setTimeout(r, 40))

      const spritePath = join(REPO_ROOT, 'assets', 'pet', 'pet-happy.png')
      const capOpts = { maxWidth: 1280, quality: 95, includeUia: false, includeOcr: false, includeSom: false }
      await realBridge.petUpdate({
        visible: true, spritePath, tone: 'speak', badge: 'V1', title: '🐳 V1 隐形像素实测',
        body: 'Win10 分层桌宠截屏必须完全隐形且不抢前台焦点', showRms: true, rmsPct: 80, forceExpand: true,
        buttons: [{ id: 'stop', label: '急停', style: 'red' }],
      })

      let st = null
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 40))
        st = await realBridge.status()
        if (st.petVisible && st.petBounds?.width > 120 && st.petBounds?.height > 120) break
      }
      assert.equal(st?.petVisible, true, 'pet must be visible before capture A')
      assert.equal(st.petBounds.width > 120 && st.petBounds.height > 120, true, 'pet bounds must be non-empty')

      // fastHash 在桌宠显示且音量条大幅波动时不能触发窗口闪烁，且应对宠物区域屏蔽稳态抗扰
      await realBridge.fastHash({ commit: true })
      await realBridge.petUpdate({
        visible: true, spritePath, tone: 'run', badge: 'V1', title: '🐳 V1 隐形像素实测',
        body: 'RMS 呼吸波动抗干扰验证', showRms: true, rmsPct: 12, forceExpand: true,
        buttons: [{ id: 'stop', label: '急停', style: 'green' }],
      })
      await new Promise((r) => setTimeout(r, 60))
      const hashAfterRms = await realBridge.fastHash({ commit: false })
      assert.equal(hashAfterRms.ok, true)
      assert.equal(hashAfterRms.ui2dDiff <= 2, true, `fastHash ui2dDiff polluted by pet RMS: ${hashAfterRms.ui2dDiff}`)

      const capA = await realBridge.capture(capOpts)
      assert.equal(capA.ok, true)
      assert.equal((await realBridge.status()).petVisible, true, 'pet logical state must remain visible after capture A')

      await realBridge.petHide()
      await new Promise((r) => setTimeout(r, 90))
      const capB = await realBridge.capture(capOpts)
      assert.equal(capB.ok, true)
      assertNoFocusSteal(capA, 'capA'); assertNoFocusSteal(capB, 'capB')
      if (bdInfo.initFg !== '0' && capA.foreground.handle !== '0' && capB.foreground.handle !== '0') assert.equal(capA.foreground.handle !== bdInfo.hwnd && capB.foreground.handle !== bdInfo.hwnd, true, 'foreground must not land on backdrop')

      const mon = capA.monitor, pb = st.petBounds
      const sx = capA.width / Math.max(1, mon.width), sy = capA.height / Math.max(1, mon.height)
      const mappedRect = {
        x1: Math.floor((pb.left - mon.left) * sx), y1: Math.floor((pb.top - mon.top) * sy),
        x2: Math.ceil((pb.left + pb.width - mon.left) * sx), y2: Math.ceil((pb.top + pb.height - mon.top) * sy),
      }
      const pxStats = compareJpegRegionPixels(cloakSandbox, capA.jpegBase64, capB.jpegBase64, mappedRect)
      assert.equal(pxStats.total > 5000, true, `pet capture region too small: ${pxStats.total}`)
      assert.equal(pxStats.diffRatio < 0.015 && pxStats.meanAbsDiff < 2.5, true, `layered pet leaked into AI capture! stats=${JSON.stringify(pxStats)} excludedByOs=${st.petCaptureExcludedByOs}`)

      // V1b: overlay_draw(layer:'hud') 对 capture 隐形，overlay_draw(layer:'annotation') 红圈在 capture 中清晰可见
      await realBridge.overlayDraw({
        layer: 'hud', replace: true, sync: true,
        shapes: [{ type: 'box', x1: 220, y1: 220, x2: 380, y2: 380, color: '#ff00ff', fillAlpha: 230, strokeWidth: 6 }],
      })
      await new Promise((r) => setTimeout(r, 60))
      const capHud = await realBridge.capture(capOpts)
      assertNoFocusSteal(capHud, 'capHud')
      const hudRect = { x1: Math.floor(0.22 * capB.width), y1: Math.floor(0.22 * capB.height), x2: Math.ceil(0.38 * capB.width), y2: Math.ceil(0.38 * capB.height) }
      const hudStats = compareJpegRegionPixels(cloakSandbox, capHud.jpegBase64, capB.jpegBase64, hudRect)
      assert.equal(hudStats.diffRatio < 0.015 && hudStats.meanAbsDiff < 2.5, true, `HUD overlay leaked into AI capture! stats=${JSON.stringify(hudStats)}`)

      await realBridge.overlayDraw({
        layer: 'annotation', replace: true, sync: true,
        shapes: [{ type: 'box', x1: 420, y1: 220, x2: 560, y2: 360, color: '#ef4444', fillAlpha: 220, strokeWidth: 6 }],
      })
      await new Promise((r) => setTimeout(r, 60))
      const capAnn = await realBridge.capture(capOpts)
      assertNoFocusSteal(capAnn, 'capAnn')
      const annRect = { x1: Math.floor(0.42 * capB.width), y1: Math.floor(0.22 * capB.height), x2: Math.ceil(0.56 * capB.width), y2: Math.ceil(0.36 * capB.height) }
      const annStats = compareJpegRegionPixels(cloakSandbox, capAnn.jpegBase64, capB.jpegBase64, annRect)
      assert.equal(annStats.diffRatio > 0.2 && annStats.meanAbsDiff > 20, true, `annotation overlay MUST stay visible in AI capture! stats=${JSON.stringify(annStats)}`)
    } finally {
      backdrop.kill()
      await realBridge.overlayClear('all').catch(() => {})
      retireSandboxDir(cloakSandbox)
    }

    await realBridge.petHide()
    await realBridge.micConfig({ mode: 'off', pttKey: 'CapsLock' })

    // SRP-FIX-15: 真实原生 SrpgbNative.exe 键盘动作反例（空键/非法键严禁虚报 ok:true）与正例（WH_KEYBOARD_LL 实捕 SendInput F15 按下/抬起）
    const emptyKeyRes = await realBridge.act({ action: 'key', key: '' })
    assert.equal(emptyKeyRes.ok, false); assert.match(String(emptyKeyRes.error || ''), /empty_key_combo/)
    const badKeyRes = await realBridge.act({ action: 'key', key: 'NotARealKey999' })
    assert.equal(badKeyRes.ok, false); assert.match(String(badKeyRes.error || ''), /unsupported_key_combo/)
    assert.equal((await realBridge.act({ action: 'key', combo: 'Ctrl+NotARealKey999' })).ok, false)

    const keyProbe = startRealKeyProbe(0x7E, 0x534B5944, 6000)
    const keyEngine = new SrpgbEngine({}, {
      native: realBridge,
      config: { steadyGate: false, ttsMuted: true, includeOcr: false, includeUia: false, burnGuardEnabled: false, safetyBrake: false },
    })
    try {
      await keyProbe.ready
      const keyExec = await keyEngine.executeActions({ actions: [{ type: 'key', key: 'F15' }], waitSteadyAfter: false, observeAfter: false })
      assert.equal(keyExec.ok, true, `real F15 executeActions failed: ${keyExec.haltedReason}`)
      assert.equal(keyExec.executed.length === 1 && keyExec.executed[0].ok === true, true)
      const cap = await keyProbe.result
      assert.equal(cap.ok === true && cap.vk === 0x7E && cap.extraTag === 0x534B5944 && cap.down >= 1 && cap.up >= 1, true, `F15 hook miss: ${JSON.stringify(cap)}`)
    } finally {
      keyProbe.kill()
      await keyEngine.dispose()
    }
  } finally {
    await realBridge.dispose()
  }
})

test('S-05: 3-switch voice independence, echo-guard pitfall fixes (muted queue & <=6 char short command) & GUI set_ptt_key persistence', async () => {
  // 1) 回声抑制真坑专项验证：AI 较长提问句包含“别烧，硬抗”时，玩家回答 <=6 字短口令“别烧，硬抗”绝不能误判为自回声！
  const now = Date.now()
  const aiQuestion = '检测到受击烧牌危机弹窗，请问你要确认烧牌抵消伤害，还是别烧，硬抗承受伤害？'
  const shortReplyCheck = isSelfEchoTranscript('别烧，硬抗', [{ text: aiQuestion, ts: now }], now, 10000)
  assert.equal(shortReplyCheck.isEcho, false, 'short <=6 char command "别烧，硬抗" MUST NOT be misclassified as self-echo')

  // 真自回声（与 AI 播报完整一致或长片段高度重合）仍必须被准确过滤
  const trueEchoCheck = isSelfEchoTranscript('旗手先攻十八', [{ text: '旗手先攻十八', ts: now }], now, 10000)
  assert.equal(trueEchoCheck.isEcho, true)

  // 2) 三组开关独立、静音绝不污染 recentSpoken、以及桌宠 set_ptt_key 持久化与非法 pttKey 拦截
  assert.deepEqual(normalizePttKey('ralt'), { ok: true, key: 'RightAlt' })
  assert.deepEqual(normalizePttKey('xbutton1'), { ok: true, key: 'MouseX1' })
  assert.deepEqual(normalizePttKey('`'), { ok: true, key: 'Oemtilde' })
  assert.equal(normalizePttKey('IllegalKey999').ok, false)
  assert.equal(normalizePttKey('').ok, false)

  const tmpRoot = makeSandboxDir('srpgb-voice-')
  try {
    const mockNative = new VoiceMockNative()
    const steered = []
    const registeredTools = new Map()
    const strictDshTts = createStrictDshTtsService()
    let sttSeq = 0
    const mockCtx = {
      tools: {
        register: (spec) => {
          registeredTools.set(spec.name, spec)
          return () => registeredTools.delete(spec.name)
        },
      },
      agents: {
        list: () => [{
          id: 'main',
          async steer(m) {
            assert.equal(typeof m === 'object' && m !== null && m.role === 'user' && Array.isArray(m.content) && m.source?.kind === 'user', true)
            steered.push(m)
          },
        }],
      },
      textToSpeech: strictDshTts,
    }

    const plugin = apply(mockCtx, {
      root: tmpRoot,
      native: mockNative,
      transcribeImpl: async ({ config }) => {
        sttSeq++
        return {
          text: sttSeq === 1 ? '旗手先攻十八' : '别烧，硬抗',
          provider: config.sttProvider,
          sttMs: 35,
        }
      },
    })
    await plugin.ready

    // V3: SenseVoice 默认目录对齐 models/sensevoice-onnx，仅当 onnx 不存在且旧 small-int8 存在时回退
    assert.equal(resolveDefaultSenseVoiceModelPath({ senseVoiceModelPath: 'D:\\SV' }), 'D:\\SV')
    assert.equal(resolveDefaultSenseVoiceModelPath({}, { DSH_HOME: 'D:\\TestDsh' }), join('D:\\TestDsh', 'models', 'sensevoice-onnx'))
    assert.equal(resolveDefaultSenseVoiceModelPath({}, {}), '')
    const dshLegacyOnly = join(tmpRoot, 'dsh-legacy-only')
    mkdirSync(join(dshLegacyOnly, 'models', 'sensevoice-small-int8'), { recursive: true })
    assert.equal(resolveDefaultSenseVoiceModelPath({}, { DSH_HOME: dshLegacyOnly }), join(dshLegacyOnly, 'models', 'sensevoice-small-int8'))
    mkdirSync(join(dshLegacyOnly, 'models', 'sensevoice-onnx'), { recursive: true })
    assert.equal(resolveDefaultSenseVoiceModelPath({}, { DSH_HOME: dshLegacyOnly }), join(dshLegacyOnly, 'models', 'sensevoice-onnx'))

    // V3: 真实 SpeechPreparationOptions / SpeechRequest 契约校验 + 宿主锁定 modelDirectory 如实探测告警
    const hostSvDir = join(dshLegacyOnly, 'models', 'sensevoice-onnx')
    const sttPrepareCalls = []
    const sttResolveCalls = []
    const svProvider = {
      info: { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', location: 'host-local', languages: ['auto', 'zh'] },
      preparation: {
        config: { dataRoot: dshLegacyOnly, modelDirectory: hostSvDir },
        snapshot: () => ({ phase: 'ready' }),
      },
    }
    const strictSttCtx = {
      speechToText: {
        providers: new Map([['sensevoice-local', { provider: svProvider }]]),
        listProviders: () => [svProvider.info],
        snapshot: () => ({ providers: [{ ...svProvider.info, preparation: { phase: 'ready' } }] }),
        prepare(id, options) {
          assert.equal(id, 'sensevoice-local')
          if (options !== undefined) {
            for (const k of Object.keys(options)) {
              assert.equal(k, 'downloadSource', `SpeechPreparationOptions must not contain invalid key: ${k}`)
            }
          }
          sttPrepareCalls.push({ id, options })
        },
        resolve(req) {
          for (const k of Object.keys(req)) {
            assert.equal(['audio', 'providerId', 'language'].includes(k), true, `SpeechRequest must not contain invalid key: ${k}`)
          }
          sttResolveCalls.push(req)
          return { provider: svProvider, audio: req.audio, language: req.language || 'auto' }
        },
        async transcribe(spec, signal) {
          assert.ok(signal && typeof signal.throwIfAborted === 'function')
          signal.throwIfAborted()
          return { text: '测试转写结果', audioSeconds: 0.2, inferenceSeconds: 0.03 }
        },
      },
    }

    const customDir = join(tmpRoot, 'custom-sv-dir')
    const mismatchStatus = getVoiceStatus(strictSttCtx, { senseVoiceModelPath: customDir }, { DSH_HOME: dshLegacyOnly })
    assert.equal(mismatchStatus.effectiveSenseVoiceModelPath, hostSvDir)
    assert.equal(mismatchStatus.customModelPathConfigured, true)
    assert.equal(mismatchStatus.customModelPathEffective, false)
    assert.match(mismatchStatus.senseVoicePathWarning, /modelDirectory/)

    const matchStatus = getVoiceStatus(strictSttCtx, { senseVoiceModelPath: hostSvDir }, { DSH_HOME: dshLegacyOnly })
    assert.equal(matchStatus.customModelPathEffective, true)
    assert.equal(matchStatus.senseVoicePathWarning, '')

    const prepRes = prepareLocalSenseVoice(strictSttCtx, { senseVoiceModelPath: customDir }, { DSH_HOME: dshLegacyOnly })
    assert.equal(prepRes.ok, true)
    assert.equal(prepRes.modelPath, hostSvDir)
    assert.equal(prepRes.customModelPathEffective, false)
    assert.match(prepRes.warning, /modelDirectory/)
    assert.equal(sttPrepareCalls.length, 1)
    assert.equal(sttPrepareCalls[0].options, undefined)

    const sampleWav = encodePcm16ToWav(new Int16Array(1600), 16000)
    const trRes = await transcribeWav({
      ctx: strictSttCtx,
      wavBytes: sampleWav,
      config: { sttProvider: 'sensevoice-local', senseVoiceModelPath: customDir },
      env: { DSH_HOME: dshLegacyOnly },
    })
    assert.equal(trRes.text, '测试转写结果')
    assert.equal(trRes.modelPath, hostSvDir)
    assert.match(trRes.modelPathWarning, /modelDirectory/)
    assert.equal(sttResolveCalls.length, 1)
    assert.equal('modelPath' in sttResolveCalls[0], false)

    // V3b: 严格模拟真实 Cordis Proxy 契约（每次返回新 Proxy + 重复 register 抛错 + 多 cleanup 同步注销），验证连续调用/热切换/切回默认/释放
    const dynDshHome = join(tmpRoot, 'dsh-dyn-sv')
    const dynPkgDir = join(dynDshHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text-sensevoice')
    mkdirSync(dynPkgDir, { recursive: true })
    writeFileSync(join(dynDshHome, 'profiles', 'dsh-tui', 'package.json'), '{"name":"dsh-profile-dsh-tui","private":true}\n', 'utf8')
    writeFileSync(join(dynPkgDir, 'package.json'), '{"name":"@deepseek-ai/dsh-experimental-speech-to-text-sensevoice","main":"index.cjs"}\n', 'utf8')
    writeFileSync(join(dynPkgDir, 'index.cjs'), [
      'exports.Config = (c) => ({ precision: "int8", ...c });',
      'exports.apply = (ctx, cfg) => {',
      '  ctx.effect(() => async () => { await new Promise((r) => setTimeout(r, 15)); });',
      '  ctx.effect(() => {',
      '    const unreg = ctx.speechToText.register({',
      '      info: { id: cfg.providerId, name: "SenseVoiceCustom", location: "host-local", languages: ["auto", "zh"] },',
      '      preparation: { config: cfg, snapshot: () => ({ phase: "ready" }), prepare: () => {} },',
      '      transcribe: async () => ({ text: "custom:" + cfg.modelDirectory, audioSeconds: 0.2, inferenceSeconds: 0.01 }),',
      '    });',
      '    return async () => { const p = unreg(); await Promise.resolve(); await p; };',
      '  });',
      '};',
    ].join('\n') + '\n', 'utf8')

    let customDisposed = 0
    let registerCalls = 0
    const dynProviders = new Map([['sensevoice-local', { provider: svProvider }]])
    const dynPrepIds = []
    const backingStt = {
      providers: dynProviders,
      register(provider) {
        if (dynProviders.has(provider.info.id)) throw new Error(`Duplicate provider: ${provider.info.id}`)
        registerCalls++
        dynProviders.set(provider.info.id, { provider })
        return async () => { customDisposed++; dynProviders.delete(provider.info.id); await Promise.resolve() }
      },
      listProviders: () => [...dynProviders.values()].map((r) => r.provider.info),
      snapshot: () => ({ providers: [...dynProviders.values()].map((r) => ({ ...r.provider.info, preparation: r.provider.preparation.snapshot() })) }),
      prepare(id) { dynPrepIds.push(id) },
      resolve(req) { return { provider: dynProviders.get(req.providerId).provider, audio: req.audio, language: req.language || 'auto' } },
      async transcribe(spec, signal) { signal.throwIfAborted(); return spec.provider.transcribe(spec, signal) },
    }
    const dynSttCtx = {
      get(name) { return name === 'speechToText' ? new Proxy(backingStt, {}) : undefined },
      get speechToText() { return new Proxy(backingStt, {}) },
    }
    assert.notEqual(dynSttCtx.get('speechToText'), dynSttCtx.get('speechToText'), 'mock must return fresh Proxy per get()')
    assert.notEqual(dynSttCtx.speechToText, dynSttCtx.speechToText, 'mock must return fresh Proxy per getter')

    const customDir1 = join(tmpRoot, 'sv-custom-1'), customDir2 = join(tmpRoot, 'sv-custom-2'), dynEnv = { DSH_HOME: dynDshHome }
    const assertCustomStatus = (st, expectedPath) => {
      assert.equal(st.senseVoiceProviderId, 'sensevoice-custom')
      assert.equal(st.effectiveSenseVoiceModelPath, expectedPath)
      assert.equal(st.customModelPathEffective, true)
      assert.equal(st.senseVoicePathWarning, '')
    }
    const defSt = getVoiceStatus(dynSttCtx, {}, dynEnv)
    assert.equal(defSt.senseVoiceProviderId, 'sensevoice-local')
    assert.equal(defSt.senseVoicePathWarning, '')

    assertCustomStatus(getVoiceStatus(dynSttCtx, { senseVoiceModelPath: customDir1 }, dynEnv), customDir1)
    assertCustomStatus(getVoiceStatus(dynSttCtx, { senseVoiceModelPath: customDir1 }, dynEnv), customDir1)
    assert.equal(registerCalls, 1, 'second call with same path must reuse existing registration across fresh Proxies')

    const dynPrep = prepareLocalSenseVoice(dynSttCtx, { senseVoiceModelPath: customDir1 }, dynEnv)
    assert.equal(dynPrep.providerId, 'sensevoice-custom')
    assert.equal(dynPrepIds[0], 'sensevoice-custom')
    const dynTr = await transcribeWav({ ctx: dynSttCtx, wavBytes: sampleWav, config: { sttProvider: 'sensevoice-local', senseVoiceModelPath: customDir1 }, env: dynEnv })
    assert.equal(dynTr.provider, 'sensevoice-custom')
    assert.equal(dynTr.text, `custom:${customDir1}`)

    assertCustomStatus(getVoiceStatus(dynSttCtx, { senseVoiceModelPath: customDir2 }, dynEnv), customDir2)
    assert.equal(registerCalls, 2)
    assert.equal(customDisposed >= 1, true, 'hot-switching senseVoiceModelPath must synchronously unregister old custom instance')

    assert.equal(getVoiceStatus(dynSttCtx, {}, dynEnv).senseVoiceProviderId, 'sensevoice-local')
    assert.equal(dynProviders.has('sensevoice-custom'), false, 'switching back to default must synchronously unregister custom provider')

    assertCustomStatus(getVoiceStatus(dynSttCtx, { senseVoiceModelPath: customDir2 }, dynEnv), customDir2)
    assert.equal(dynProviders.has('sensevoice-custom'), true)
    assert.equal(await disposeCustomSenseVoiceProvider(dynSttCtx), true)
    assert.equal(dynProviders.has('sensevoice-custom'), false)
    assert.equal(await disposeCustomSenseVoiceProvider(dynSttCtx), false)

    // 桌宠 HUD 录键完成 set_ptt_key 事件 -> 实时更新 config.pttKey 并持久化到 config.json
    mockNative.emit('set_ptt_key', { pttKey: 'MouseX2' })
    assert.equal(plugin.engine.config.pttKey, 'MouseX2')
    await new Promise((r) => setTimeout(r, 120))
    const savedCfg = JSON.parse(readFileSync(join(tmpRoot, 'config.json'), 'utf8'))
    assert.equal(savedCfg.pttKey, 'MouseX2')
    assert.equal('externalApiKey' in savedCfg, false, 'must never persist external LLM API keys')

    // V3: srpgb_voice 传入非法 pttKey 必须立即返回 ok:false 且严禁污染 config 与 config.json
    const voiceTool = registeredTools.get('srpgb_voice')
    const badVoiceRes = await voiceTool.execute({ micMode: 'always_on', pttKey: 'NotAValidKey999' })
    assert.equal(badVoiceRes.ok, false)
    assert.equal(plugin.engine.config.pttKey, 'MouseX2', 'invalid pttKey must not overwrite engine.config.pttKey')
    const afterBadCfg = JSON.parse(readFileSync(join(tmpRoot, 'config.json'), 'utf8'))
    assert.equal(afterBadCfg.pttKey, 'MouseX2', 'invalid pttKey must not pollute config.json')

    // V3: _normalizeConfig 遇到旧文件非法 pttKey 自动回退 DEFAULT_PTT_KEY
    assert.equal(plugin.engine._normalizeConfig({ pttKey: 'CorruptOldKey' }).pttKey, DEFAULT_PTT_KEY)

    // V4: engine 监听 ptt_capture_changed 事件实时同步 _capturingPttKey
    mockNative.emit('ptt_capture_changed', { capturingPttKey: true, pttKey: 'MouseX2' })
    assert.equal(plugin.engine._capturingPttKey, true)
    mockNative.emit('ptt_capture_changed', { capturingPttKey: false, pttKey: 'MouseX2' })
    assert.equal(plugin.engine._capturingPttKey, false)

    // A1 / A2 / A3 独立切换
    await plugin.engine._handleNativePetAction({ action: 'cycle_mic_mode' }) // off -> always_on
    assert.equal(plugin.engine.config.micMode, 'always_on')
    assert.equal(mockNative.micState.handleOpen, true)

    await plugin.engine._handleNativePetAction({ action: 'cycle_stt_provider' })
    assert.equal(plugin.engine.config.sttProvider, 'deepseek-asr')
    assert.equal(plugin.engine.config.micMode, 'always_on')

    // A3 静音模式下 speakText 只更新气泡，绝不发声且绝不写入 recentSpoken！
    plugin.engine.updateConfig({ ttsMuted: true })
    const beforeQueueLen = plugin.engine.voiceRuntime.recentSpoken.length
    const mutedSp = await plugin.engine.speakText('静音测试气泡文本绝不入回声队列')
    assert.equal(mutedSp.muted, true)
    assert.equal(mutedSp.bubbleUpdated, true)
    assert.equal(plugin.engine.voiceRuntime.recentSpoken.length, beforeQueueLen)

    // A3 5 种音色播报验证 + V2 真实 DSH TextToSpeech (resolve + synthesize AsyncIterable<Uint8Array> 24kHz PCM -> RIFF WAV)
    for (const voice of ['Huihui', 'Yaoyao', 'Kangkang', 'stella', 'tide']) {
      plugin.engine.updateConfig({ ttsVoice: voice, ttsMuted: false })
      const sp = await plugin.engine.voiceRuntime.speak('旗手先攻十八', { dryRun: true })
      assert.equal(sp.ok, true, `voice ${voice} failed`)
      if (voice === 'stella' || voice === 'tide') {
        assert.equal(sp.provider, 'deepseek', `cloud voice ${voice} must hit deepseek provider, got ${sp.provider}`)
        assert.equal(sp.sampleRate, 24000)
        const lastWavCall = mockNative.ttsCalls[mockNative.ttsCalls.length - 1]
        assert.equal(lastWavCall.kind, 'wav')
        assert.equal(lastWavCall.voice, voice)
        assert.equal(lastWavCall.wavBuf.subarray(0, 4).toString('ascii'), 'RIFF')
        assert.equal(lastWavCall.wavBuf.subarray(8, 12).toString('ascii'), 'WAVE')
        assert.equal(lastWavCall.wavBuf.readUInt16LE(22), 1)
        assert.equal(lastWavCall.wavBuf.readUInt32LE(24), 24000)
        assert.equal(lastWavCall.wavBuf.readUInt16LE(34), 16)
        assert.equal(lastWavCall.wavBuf.readUInt32LE(40), 1920)
        assert.equal(lastWavCall.wavBuf.length, 44 + 1920)
      }
    }
    assert.equal(plugin.engine.voiceRuntime.recentSpoken.length, beforeQueueLen, 'dryRun speaks must NOT pollute recentSpoken')

    // V2: stopSpeaking() 必须通过 AbortSignal 立即中止在途云端 synthesize 流，且不回退 OneCore、不污染 recentSpoken
    const prevTtsCtx = plugin.engine.voiceRuntime.ctx.textToSpeech
    plugin.engine.voiceRuntime.ctx.textToSpeech = createStrictDshTtsService({ delayMs: 250 })
    const callsBeforeAbort = mockNative.ttsCalls.length
    plugin.engine.updateConfig({ ttsVoice: 'stella', ttsMuted: false })
    const inFlightSpeak = plugin.engine.voiceRuntime.speak('这段话会在合成中途被打断', { dryRun: false })
    await new Promise((r) => setTimeout(r, 30))
    await plugin.engine.voiceRuntime.stopSpeaking()
    const abortedRes = await inFlightSpeak
    assert.equal(abortedRes.aborted, true, 'stopSpeaking must abort in-flight cloud TTS')
    assert.equal(mockNative.ttsCalls.length, callsBeforeAbort, 'aborted cloud TTS must NOT fall back to OneCore')
    assert.equal(plugin.engine.voiceRuntime.recentSpoken.length, beforeQueueLen, 'aborted cloud TTS must NOT pollute recentSpoken')
    plugin.engine.voiceRuntime.ctx.textToSpeech = prevTtsCtx
    assert.equal(wrapPcm16BytesToWav(new Uint8Array(400), 24000).byteLength, 444)

    // 真实非 dryRun 播报入队 recentSpoken，随后自回声被过滤、短口令“别烧，硬抗”放行不被误杀
    await plugin.engine.voiceRuntime.speak('旗手先攻十八', { dryRun: false })
    assert.equal(plugin.engine.voiceRuntime.recentSpoken.length, beforeQueueLen + 1)
    plugin.engine.voiceRuntime.recentSpoken.push({ text: aiQuestion, ts: Date.now() })
    const wav = encodePcm16ToWav(new Int16Array(3200), 16000)
    const echoRes = await plugin.engine.voiceRuntime.processWavBytes(wav, { mode: 'always_on' })
    assert.equal(echoRes.ignored, true)
    assert.equal(echoRes.reason, 'self_echo')

    const shortRes = await plugin.engine.voiceRuntime.processWavBytes(wav, { mode: 'always_on' })
    assert.equal(shortRes.ignored, false)
    assert.equal(shortRes.text, '别烧，硬抗')
    assert.equal(steered.some((m) => m.content[0].text.includes('别烧，硬抗')), true)

    // 关麦释放原生句柄
    plugin.engine.updateConfig({ micMode: 'off' })
    await plugin.engine.voiceRuntime.applyConfig(plugin.engine.config)
    assert.equal(mockNative.micState.handleOpen, false)

    await plugin.dispose()
  } finally {
    retireSandboxDir(tmpRoot)
  }
})
