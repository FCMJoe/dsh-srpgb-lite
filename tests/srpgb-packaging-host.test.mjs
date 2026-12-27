import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { OFFICIAL_VOICE_BUNDLES } from '../bin/dsh-srpgb-lite.js'
import * as pluginModule from '../src/index.js'
import { apply, inject, name, resolveDataRoot } from '../src/index.js'
import { listNativeSources } from '../src/native-bridge.js'
import { disposeCustomSenseVoiceProvider, getVoiceStatus, transcribeWav } from '../src/voice.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(TEST_DIR, '..')
const CLI_PATH = join(REPO_ROOT, 'bin', 'dsh-srpgb-lite.js')
const TEST_TMP_ROOT = join(REPO_ROOT, '.local', 'test-tmp')
const RETIRED_ROOT = join(REPO_ROOT, '.local', 'retired')
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='

function makeSandboxDir(prefix) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TEST_TMP_ROOT, prefix))
}

function retireSandboxDir(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return
  mkdirSync(RETIRED_ROOT, { recursive: true })
  renameSync(dirPath, join(RETIRED_ROOT, `${basename(dirPath)}-${Date.now()}`))
}

class HostTestNativeBridge extends EventEmitter {
  constructor() {
    super()
    this.platform = 'win32'
    this.supportsNativePet = true
    this.inputsReleased = 0
    this.disarmCalls = 0
    this.captureCalls = 0
    this.disposed = false
    this.pttKey = 'CapsLock'
  }
  async ensureStarted() { return { event: 'ready', pid: 88888, nativePet: true, nativeOcr: true, pttKey: this.pttKey } }
  async armGuard() { return { ok: true, armed: true } }
  async disarmGuard() { this.disarmCalls++; return { ok: true, armed: false } }
  async releaseInputs() { this.inputsReleased++; return { ok: true } }
  async capture() {
    this.captureCalls++
    return {
      ok: true,
      frameGen: this.captureCalls,
      captureTs: Date.now(),
      width: 1280,
      height: 720,
      jpegBase64: TINY_JPEG_B64,
      hash: `000000000000000${this.captureCalls}`,
      boardHash: `111111111111111${this.captureCalls}`,
      ui2dHash: '2222222222222221',
      foreground: { process: 'Frosthaven', title: 'Frosthaven' },
      elements: [],
      ocrLines: [{ text: '旗手 先攻18 攻击4', x: 300, y: 840, zone: 'ui_2d' }],
      dialogTexts: [],
      timingMs: { ocr: 12 },
    }
  }
  async fastHash() { return { ok: true, hash: '1111111111111111', boardHash: '2222222222222222', ui2dHash: '3333333333333333' } }
  async act() { return { ok: true, hoverMs: 70 } }
  async petUpdate() { return { ok: true, visible: true } }
  async petHide() { return { ok: true, visible: false } }
  async overlayAnnotate() { return { ok: true } }
  async overlayClear() { return { ok: true } }
  async micConfig({ mode = 'off', pttKey = 'CapsLock' } = {}) { this.pttKey = pttKey; return { ok: true, mode, pttKey, handleOpen: mode !== 'off' } }
  async setPttKey(pttKey) { if (pttKey) this.pttKey = pttKey; return { ok: true, pttKey: this.pttKey } }
  async ttsSpeak() { return { ok: true, wavBytes: 12000 } }
  async ttsStop() { return { ok: true } }
  async dispose() { this.disposed = true }
}

function assertValidDshUserMessage(msg, label = 'agent.steer') {
  assert.equal(typeof msg, 'object', `${label}: UserMessage must be an object (bare string forbidden)`)
  assert.notEqual(msg, null, `${label}: UserMessage must not be null`)
  assert.equal(typeof msg.id, 'string', `${label}: UserMessage.id must be string`)
  assert.equal(msg.id.length > 0, true, `${label}: UserMessage.id must be non-empty`)
  assert.equal(msg.role, 'user', `${label}: UserMessage.role must be "user"`)
  assert.equal(Array.isArray(msg.content), true, `${label}: UserMessage.content must be array`)
  assert.equal(msg.content.length >= 1, true, `${label}: UserMessage.content must be non-empty`)
  assert.equal(msg.content[0]?.type, 'text', `${label}: UserMessage.content[0].type must be "text"`)
  assert.equal(typeof msg.content[0]?.text, 'string', `${label}: UserMessage.content[0].text must be string`)
  assert.equal(typeof msg.source, 'object', `${label}: UserMessage.source must be object`)
  assert.equal(msg.source?.kind, 'user', `${label}: UserMessage.source.kind must be "user"`)
}

function assertValidDshCancelCause(cause, label = 'agent.cancel') {
  assert.equal(typeof cause, 'object', `${label}: AgentCancelCause must be an object (bare string forbidden)`)
  assert.notEqual(cause, null, `${label}: AgentCancelCause must not be null`)
  assert.equal(['user', 'parent', 'hook', 'disposed'].includes(cause.kind), true, `${label}: invalid AgentCancelCause.kind="${cause?.kind}"`)
  if (cause.kind === 'hook') {
    assert.equal(typeof cause.reason, 'string', `${label}: hook cancel cause must carry string reason`)
    assert.equal(cause.reason.length > 0, true, `${label}: hook cancel cause reason must be non-empty`)
  }
}

const DSH_SCHEMA_ALLOWED_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function assertDshSchemaSubset(node, path) {
  assert.equal(typeof node === 'object' && node !== null && !Array.isArray(node), true, `${path}: schema node must be plain object`)
  for (const key of Object.keys(node)) {
    assert.equal(
      DSH_SCHEMA_ALLOWED_KEYS.has(key),
      true,
      `${path}: unsupported DSH JSON Schema keyword "${key}" (forbidden: minimum/maximum/minItems/maxItems etc.)`
    )
  }
  if (node.properties) {
    for (const [k, child] of Object.entries(node.properties)) {
      assertDshSchemaSubset(child, `${path}.properties.${k}`)
    }
  }
  if (node.items) {
    assertDshSchemaSubset(node.items, `${path}.items`)
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => assertDshSchemaSubset(branch, `${path}.oneOf[${idx}]`))
  }
}

function assertStrictJsonSchema(schema, toolName) {
  assert.equal(schema.type, 'object', `${toolName}: parameters.type must be object`)
  assert.equal(schema.additionalProperties, false, `${toolName}: additionalProperties must be false`)
  assert.equal(typeof schema.properties, 'object', `${toolName}: properties must be object`)
  assert.equal(Array.isArray(schema.required), true, `${toolName}: required must be array inside parameters`)
  for (const r of schema.required) {
    assert.equal(r in schema.properties, true, `${toolName}: required key "${r}" missing from properties`)
  }
  assertDshSchemaSubset(schema, `${toolName}.parameters`)
}

test('S-01: MIT dual-copyright, DSH 0.3/0.4 packaging, zero legacy bypass modules & strict DSH_HOME enforcement', () => {
  assert.equal(name, 'dsh-srpgb-lite')
  assert.deepEqual(inject, ['attachments', 'tools', 'agents'])

  const lic = readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8')
  assert.match(lic, /MIT License/)
  assert.match(lic, /Copyright \(c\) 2026 anfreshman/)
  assert.match(lic, /Copyright \(c\) 2026 FCMJoe/)

  for (const gone of ['llm-fast.js', 'planner.js', 'reflector.js', 'grounder.js', 'protocol.js', 'memory-store.js']) {
    assert.equal(existsSync(join(REPO_ROOT, 'src', gone)), false, `legacy bypass module src/${gone} must be removed`)
  }

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.3.0-rc.1 <1.0.0')
  assert.equal(pkg.icon, './assets/pet/pet-happy.png')
  assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports?.['./locale/*'], './locale/*.json')
  assert.equal(apply.prototype, undefined, 'apply must be a non-constructor arrow function for Cordis _execute')
  assert.equal(pkg.dsh?.compatibility?.profiles?.includes('dsh-tui'), true)
  for (const reqFile of ['assets/pet', 'bin', 'guides', 'locale', 'native', 'src', 'cordis.patch.yml', 'PATCHES.md', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.equal(pkg.files.includes(reqFile), true, `package.json files must include ${reqFile}`)
  }
  for (const forbiddenFile of ['docs/SPEC.md', 'docs/ENGINEERING.md', 'AGENTS.md', 'STATE.md']) {
    assert.equal(pkg.files.includes(forbiddenFile), false, `package.json files must exclude internal file ${forbiddenFile}`)
  }

  for (const loc of ['zh.json', 'en.json']) {
    const data = JSON.parse(readFileSync(join(REPO_ROOT, 'locale', loc), 'utf8'))
    assert.equal(typeof data.meta?.title, 'string')
    assert.equal(data.meta.title.length > 0, true)
    assert.equal(typeof data.meta?.description, 'string')
    assert.equal(data.meta.description.length > 0, true)
  }

  const nativeSources = listNativeSources()
  assert.equal(nativeSources.length >= 16, true, `expected modular native/*.cs files, got ${nativeSources.length}`)

  // 缺 DSH_HOME 与 DSH_SRPGB_LITE_HOME 必须直接抛错，严禁回退用户主目录
  assert.throws(() => resolveDataRoot({}), /DSH_HOME/)
  assert.throws(() => resolveDataRoot({ DSH_HOME: '   ' }), /DSH_HOME/)
  assert.equal(resolveDataRoot({ DSH_HOME: 'D:\\IsolatedDsh' }), join('D:\\IsolatedDsh', 'dsh-srpgb-lite'))
  assert.equal(
    resolveDataRoot({ DSH_HOME: 'D:\\IsolatedDsh', DSH_SRPGB_LITE_HOME: 'E:\\CustomSrpgb' }),
    'E:\\CustomSrpgb'
  )
})

test('S-01/S-02 E2E: isolated DSH_HOME (profiles/dsh-tui) CLI install/uninstall + host-context mount + agent.steer/cancel', async () => {
  const isoHome = makeSandboxDir('srpgb-dsh-home-')
  try {
    const profileDir = join(isoHome, 'profiles', 'dsh-tui')
    mkdirSync(profileDir, { recursive: true })
    const profilePkgPath = join(profileDir, 'package.json')
    writeFileSync(profilePkgPath, JSON.stringify({
      name: 'dsh-profile-dsh-tui',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['dsh-experimental-voice-input-bundle'] } },
    }, null, 2) + '\n', 'utf8')

    // 1) 无 DSH_HOME 运行 install-dsh 必须明确报错、非 0 退出且输出干净单行错误（不刷调用栈）
    const cleanEnv = { ...process.env }
    delete cleanEnv.DSH_HOME
    delete cleanEnv.DSH_SRPGB_LITE_HOME
    const failRun = spawnSync(process.execPath, [CLI_PATH, 'install-dsh'], {
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.notEqual(failRun.status, 0, 'install-dsh without DSH_HOME must fail with non-zero exit')
    const failText = `${failRun.stdout}\n${failRun.stderr}`
    assert.match(failText, /DSH_HOME/)
    assert.match(failText, /\[dsh-srpgb-lite\]/)
    assert.equal(/at resolveDshHome\b/.test(failText), false, 'CLI error must not dump raw JS stack trace')

    // V1: 验证 .gitignore 完整拦截全部构建目录与二进制扩展名（有 .git 时走 git check-ignore，无 .git 净室时直接校验 .gitignore 规则）
    if (existsSync(join(REPO_ROOT, '.git'))) {
      const ignoreCheck = spawnSync('git', [
        '-C', REPO_ROOT, 'check-ignore',
        'native/bin/x.exe', 'foo.dll', 'foo.obj', 'build/x', 'dist/x', 'foo.pdb', 'foo.sha256',
      ], { encoding: 'utf8' })
      assert.equal(ignoreCheck.status, 0, `.gitignore check-ignore failed: ${ignoreCheck.stderr}`)
      const ignoredLines = ignoreCheck.stdout.trim().split(/\r?\n/).filter(Boolean)
      assert.equal(ignoredLines.length, 7, `all 7 binary/build probes must be ignored, got: ${ignoredLines.join(', ')}`)
    } else {
      const gitignoreLines = new Set(
        readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#'))
      )
      for (const rule of ['native/bin/', 'dist/', 'build/', '*.exe', '*.dll', '*.pdb', '*.obj', '*.sha256', '.local/']) {
        assert.equal(gitignoreLines.has(rule), true, `.gitignore must contain cleanroom exclusion rule: ${rule}`)
      }
    }

    // 2) 指定隔离 DSH_HOME 实跑 install-dsh 精准写入 profiles/dsh-tui/package.json、建立 node_modules 链接并生成备份
    const okInstall = spawnSync(process.execPath, [CLI_PATH, 'install-dsh', '--dsh-home', isoHome, '--skip-build'], {
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(okInstall.status, 0, `install-dsh failed: ${okInstall.stderr}`)
    const installedPkg = JSON.parse(readFileSync(profilePkgPath, 'utf8'))
    assert.equal(installedPkg.dependencies['dsh-srpgb-lite'], 'link:' + REPO_ROOT.replace(/\\/g, '/'))
    assert.equal(installedPkg.dsh.profile.bundles.includes('dsh-srpgb-lite'), true)
    assert.deepEqual(OFFICIAL_VOICE_BUNDLES, ['@deepseek-ai/dsh-experimental-voice-input-bundle', '@deepseek-ai/dsh-read-aloud-bundle'])
    for (const bundleName of OFFICIAL_VOICE_BUNDLES) {
      assert.equal(installedPkg.dsh.profile.bundles.includes(bundleName), false)
    }
    assert.equal(installedPkg.dsh.profile.bundles.includes('dsh-experimental-voice-input-bundle'), false)
    assert.equal(installedPkg.dsh.profile.bundles.includes('dsh-read-aloud-bundle'), false)
    const linkPath = join(profileDir, 'node_modules', 'dsh-srpgb-lite')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, 'install-dsh must create node_modules/dsh-srpgb-lite symlink/junction')
    const profileReq = createRequire(profilePkgPath)
    assert.equal(existsSync(profileReq.resolve('dsh-srpgb-lite/package.json')), true)
    const zhLocPath = profileReq.resolve('dsh-srpgb-lite/locale/zh.json')
    const enLocPath = profileReq.resolve('dsh-srpgb-lite/locale/en.json')
    const zhLoc = JSON.parse(readFileSync(zhLocPath, 'utf8'))
    const enLoc = JSON.parse(readFileSync(enLocPath, 'utf8'))
    assert.equal(typeof zhLoc.meta?.title === 'string' && zhLoc.meta.title.length > 0, true)
    assert.equal(typeof enLoc.meta?.title === 'string' && enLoc.meta.title.length > 0, true)

    // 2b) --with-voice 自动清理旧无作用域短名并幂等挂载带 @deepseek-ai/ 作用域的官方语音 bundle，且不破坏已有 node_modules 链接
    installedPkg.dsh.profile.bundles.push('dsh-experimental-voice-input-bundle', 'dsh-read-aloud-bundle')
    writeFileSync(profilePkgPath, JSON.stringify(installedPkg, null, 2) + '\n', 'utf8')
    for (let pass = 0; pass < 2; pass++) {
      const okVoiceInstall = spawnSync(process.execPath, [CLI_PATH, 'install-dsh', 'dsh-tui', '--dsh-home', isoHome, '--skip-build', '--with-voice'], {
        env: cleanEnv,
        encoding: 'utf8',
      })
      assert.equal(okVoiceInstall.status, 0, `install-dsh --with-voice pass ${pass + 1} failed: ${okVoiceInstall.stderr}`)
    }
    const voicePkg = JSON.parse(readFileSync(profilePkgPath, 'utf8'))
    assert.deepEqual(
      voicePkg.dsh.profile.bundles,
      ['dsh-srpgb-lite', '@deepseek-ai/dsh-experimental-voice-input-bundle', '@deepseek-ai/dsh-read-aloud-bundle']
    )
    assert.equal(voicePkg.dsh.profile.bundles.includes('dsh-experimental-voice-input-bundle'), false)
    assert.equal(voicePkg.dsh.profile.bundles.includes('dsh-read-aloud-bundle'), false)
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    const backupsAfterInstall = readdirSync(join(isoHome, 'backups'))
    assert.equal(backupsAfterInstall.some((d) => d.startsWith('dsh-srpgb-lite-dsh-tui-')), true)

    // 3) 模拟真实 Cordis 宿主上下文：仅提供 ['attachments', 'tools', 'agents']，故意不提供 llm 与 webServer
    const registeredTools = new Map()
    const savedImages = []
    const steeredMessages = []
    const cancelledCalls = []
    const mainAgent = {
      id: 'dsh-tui-main',
      active: true,
      async steer(msg) {
        assertValidDshUserMessage(msg, 'mainAgent.steer')
        steeredMessages.push(msg)
      },
      async cancel(cause, opts) {
        assertValidDshCancelCause(cause, 'mainAgent.cancel')
        cancelledCalls.push({ cause, opts })
      },
    }
    const mockCtx = {
      tools: {
        register(spec) {
          registeredTools.set(spec.name, spec)
          return () => registeredTools.delete(spec.name)
        },
      },
      attachments: {
        async saveImage(img) {
          savedImages.push(img)
          return { id: `att_${savedImages.length}`, mediaType: img.mediaType, name: img.name }
        },
      },
      agents: {
        list() { return new Map([['main', mainAgent]]) },
      },
    }

    const mockNative = new HostTestNativeBridge()
    const plugin = apply(mockCtx, {
      env: { DSH_HOME: isoHome },
      native: mockNative,
    })
    assert.equal(typeof plugin, 'function', 'apply() must return a cleanup function for Cordis disposer compatibility')
    assert.equal(plugin.name, 'dsh-srpgb-lite')
    assert.equal(plugin.pluginName, 'dsh-srpgb-lite')
    await plugin.ready

    assert.equal(plugin.dataRoot, join(isoHome, 'dsh-srpgb-lite'))
    assert.deepEqual(
      [...registeredTools.keys()].sort(),
      ['srpgb_act', 'srpgb_control', 'srpgb_observe', 'srpgb_voice']
    )

    // 校验 4 个工具全部满足 DSH 严格受限 JSON Schema 子集（禁止 minimum/maximum/minItems/maxItems）
    for (const [tName, spec] of registeredTools.entries()) {
      assertStrictJsonSchema(spec.parameters, tName)
      assertDshSchemaSubset(spec.output?.schema, `${tName}.output.schema`)
      assert.equal(typeof spec.output?.render, 'function', `${tName}: missing output.render`)
    }

    // O1: srpgb_act 空 actions 入口校验
    const emptyActRes = await registeredTools.get('srpgb_act').execute({ actions: [] }, { agent: mainAgent })
    assert.equal(emptyActRes.ok, false)
    assert.match(emptyActRes.text, /actions 不能为空/)

    // 调用 srpgb_observe 校验 ImageBlock 直返与 exec.agent 捕获
    const obsTool = registeredTools.get('srpgb_observe')
    const obsRes = await obsTool.execute({}, { agent: mainAgent })
    const rendered = obsTool.output.render(obsRes)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, /旗手 先攻18 攻击4/)
    assert.equal(rendered[1].type, 'image')
    assert.equal(rendered[1].attachment.id, 'att_1')

    // 语音与红圈标注触发 agent.steer（真实 DSH UserMessage 结构化对象）自动唤醒主会话
    mockNative.emit('overlay_annotated', {
      count: 1,
      interactive: false,
      annotations: [{ x: 610, y: 420 }],
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(steeredMessages.length >= 1, true)
    assert.match(steeredMessages[0].content[0].text, /610,420/)

    await plugin.engine.handleVoiceText('这回合旗手怎么配牌？', { provider: 'sensevoice-local', sttMs: 40 })
    assert.equal(steeredMessages.some((m) => m.content[0].text.includes('这回合旗手怎么配牌')), true)

    // Ctrl+Alt+A 挂起 -> <1s 物理松键 + agent.cancel(AgentCancelCause, { keepInbox: false })
    const tSuspend = performance.now()
    await plugin.engine.toggleTakeover('ctrl+alt+a')
    assert.equal(performance.now() - tSuspend < 1000, true)
    assert.equal(plugin.engine.state.status, 'paused_takeover')
    assert.equal(mockNative.inputsReleased >= 1, true)
    assert.equal(cancelledCalls.length >= 1, true)
    assert.equal(cancelledCalls[0].cause.kind, 'hook')
    assert.deepEqual(cancelledCalls[0].opts, { keepInbox: false })

    // 再次 Ctrl+Alt+A -> 重截最新盘面并通过 agent.steer 唤醒续打
    const capturesBefore = mockNative.captureCalls
    const steerBefore = steeredMessages.length
    await plugin.engine.toggleTakeover('ctrl+alt+a')
    assert.equal(plugin.engine.state.status, 'idle')
    assert.equal(mockNative.captureCalls > capturesBefore, true)
    assert.equal(steeredMessages.length > steerBefore, true)
    assert.match(steeredMessages[steeredMessages.length - 1].content[0].text, /恢复续打/)

    // V5: 空闲/批次间（status === 'idle'）收到原生 preempt(esc_abort) 同样 <1s 物理松键并联动 agent.cancel
    assert.equal(plugin.engine.state.status, 'idle')
    const cancelsBeforeEsc = cancelledCalls.length
    const tEsc = performance.now()
    mockNative.emit('preempt', { reason: 'esc_abort' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(performance.now() - tEsc < 1000, true)
    assert.equal(plugin.engine.state.status, 'stopped')
    assert.equal(cancelledCalls.length > cancelsBeforeEsc, true)
    assert.equal(cancelledCalls[cancelledCalls.length - 1].cause.kind, 'hook')
    assert.match(cancelledCalls[cancelledCalls.length - 1].cause.reason, /esc_abort/)

    await plugin.dispose()
    assert.equal(mockNative.disposed, true)

    // 4) uninstall-dsh 同样先备份再清理，且安全拆掉 node_modules/dsh-srpgb-lite 链接、不伤本仓源码
    const okUninstall = spawnSync(process.execPath, [CLI_PATH, 'uninstall-dsh', 'dsh-tui', '--dsh-home', isoHome], {
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(okUninstall.status, 0, `uninstall-dsh failed: ${okUninstall.stderr}`)
    const uninstalledPkg = JSON.parse(readFileSync(profilePkgPath, 'utf8'))
    assert.equal('dsh-srpgb-lite' in (uninstalledPkg.dependencies || {}), false)
    assert.equal(uninstalledPkg.dsh.profile.bundles.includes('dsh-srpgb-lite'), false)
    assert.equal(existsSync(linkPath), false, 'uninstall-dsh must cleanly unlink node_modules/dsh-srpgb-lite')
    assert.equal(existsSync(join(REPO_ROOT, 'package.json')), true, 'uninstall-dsh must never harm source repo')
    assert.equal(existsSync(join(REPO_ROOT, 'src', 'index.js')), true)
    const backupsAfterUninstall = readdirSync(join(isoHome, 'backups'))
    assert.equal(backupsAfterUninstall.some((d) => d.startsWith('dsh-srpgb-lite-uninstall-dsh-tui-')), true)
  } finally {
    retireSandboxDir(isoHome)
  }
})

test('S-05 real Cordis host integration (auto-discovered via DSH_CORDIS_ANCHOR, DSH_HOME, or PATH): fresh service Proxy + real ToolsService + SenseVoice custom switch/dispose', async (t) => {
  const anchors = []
  const seenAnchors = new Set()
  const addAnchor = (p) => {
    if (!p || seenAnchors.has(p) || !existsSync(p)) return
    seenAnchors.add(p)
    anchors.push(p)
  }
  if (process.env.DSH_CORDIS_ANCHOR) addAnchor(process.env.DSH_CORDIS_ANCHOR)
  if (process.env.DSH_HOME) addAnchor(join(process.env.DSH_HOME, 'profiles', 'dsh-tui', 'package.json'))
  for (const rawDir of (process.env.PATH || '').split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '')
    if (!dir) continue
    const up1 = dirname(dir)
    const up2 = dirname(up1)
    for (const cand of [dir, up1, up2]) {
      addAnchor(join(cand, 'package.json'))
    }
  }

  let loaded = null
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      const cordis = req('@deepseek-ai/cordis')
      const sttMod = req('@deepseek-ai/dsh-experimental-speech-to-text')
      const svPath = req.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice')
      let ToolsService = null
      try {
        const toolsMod = req('@deepseek-ai/dsh-tools')
        ToolsService = toolsMod.ToolsService || toolsMod.default || null
      } catch { /* optional if anchor lacks dsh-tools */ }
      loaded = { req, anchor, cordis, SpeechToText: sttMod.default || sttMod, svPath, ToolsService }
      break
    } catch { /* try next anchor */ }
  }
  if (!loaded) {
    t.skip('real @deepseek-ai/cordis + speech-to-text packages not discoverable via env or PATH')
    return
  }

  // 用真实宿主 Node 解析链硬证 OFFICIAL_VOICE_BUNDLES 带作用域包名真实存在且可解析，而旧无作用域短名不可解析
  for (const bundleName of OFFICIAL_VOICE_BUNDLES) {
    const resolvedPkgPath = loaded.req.resolve(`${bundleName}/package.json`)
    assert.equal(existsSync(resolvedPkgPath), true, `resolved bundle package.json must exist: ${bundleName}`)
    const bundleMeta = JSON.parse(readFileSync(resolvedPkgPath, 'utf8'))
    assert.equal(bundleMeta.name, bundleName, `resolved bundle package name mismatch for ${bundleName}`)
    const unscoped = bundleName.replace(/^@deepseek-ai\//, '')
    assert.notEqual(unscoped, bundleName, `OFFICIAL_VOICE_BUNDLES entry must carry @deepseek-ai/ scope: ${bundleName}`)
    assert.throws(
      () => loaded.req.resolve(`${unscoped}/package.json`),
      { code: 'MODULE_NOT_FOUND' },
      `legacy unscoped bundle name must not resolve in real host: ${unscoped}`
    )
  }

  const sandbox = makeSandboxDir('srpgb-real-cordis-')
  try {
    const shimPkgDir = join(sandbox, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text-sensevoice')
    mkdirSync(shimPkgDir, { recursive: true })
    writeFileSync(join(sandbox, 'profiles', 'dsh-tui', 'package.json'), '{"name":"dsh-profile-dsh-tui","private":true}\n', 'utf8')
    writeFileSync(join(shimPkgDir, 'package.json'), '{"name":"@deepseek-ai/dsh-experimental-speech-to-text-sensevoice","main":"index.cjs"}\n', 'utf8')
    writeFileSync(join(shimPkgDir, 'index.cjs'), `module.exports = require(${JSON.stringify(loaded.svPath)});\n`, 'utf8')

    const ctx = new loaded.cordis.Context()
    new loaded.SpeechToText(ctx, {
      defaultProvider: { get: () => 'sensevoice-local' },
      autoOrder: [],
      language: { get: () => 'auto' },
    })
    assert.notEqual(ctx.get('speechToText'), ctx.get('speechToText'), 'real Cordis must return a new Proxy per get()')
    assert.equal(ctx.get('speechToText').providers, ctx.speechToText.providers, 'underlying providers Map must stay identical')

    const env = { DSH_HOME: sandbox }
    if (loaded.ToolsService) {
      const cordisErrors = []
      ctx.on('internal/error', (err) => cordisErrors.push(err))
      ctx.provide('systemPrompt')
      ctx.set('systemPrompt', { tools: () => () => {} })
      new loaded.ToolsService(ctx)
      ctx.provide('attachments')
      ctx.set('attachments', {
        async saveImage(img) {
          return { id: 'real_att_1', mediaType: img.mediaType, name: img.name }
        },
      })
      ctx.provide('agents')
      ctx.set('agents', { list: () => [] })

      const toolsSvc = ctx.get('tools')
      const waitToolsCount = async (expectedCount) => {
        for (let i = 0; i < 60; i++) {
          if (toolsSvc.registrations.getAll().length === expectedCount) return
          await new Promise((r) => setTimeout(r, 15))
        }
      }

      // ① 真实 Cordis await ctx.plugin(pluginModule, ...) 直接挂载与 fiber.dispose() 卸载（state === 2 ACTIVE，零 Invalid effect）
      const mockNative1 = new HostTestNativeBridge()
      const directFiber = await ctx.plugin(pluginModule, { env, native: mockNative1, autoBootNative: false })
      await waitToolsCount(4)
      assert.equal(directFiber.state, 2, 'direct ctx.plugin(pluginModule) fiber must reach ACTIVE (state=2)')
      assert.deepEqual(
        toolsSvc.registrations.getAll().map((entry) => entry.name).sort(),
        ['srpgb_act', 'srpgb_control', 'srpgb_observe', 'srpgb_voice']
      )
      await directFiber.dispose()
      assert.deepEqual(toolsSvc.registrations.getAll(), [], 'direct fiber.dispose() must unregister all 4 tools')
      assert.equal(mockNative1.disposed, true)

      // ② 真实 Cordis 非构造器箭头包装 await ctx.plugin((c, cfg) => apply(c, cfg), ...) 激活与卸载（零 TypeError: Invalid effect）
      const mockNative2 = new HostTestNativeBridge()
      const wrappedFiber = await ctx.plugin((c, cfg) => apply(c, cfg), { env, native: mockNative2, autoBootNative: false })
      await waitToolsCount(4)
      assert.equal(wrappedFiber.state, 2, 'arrow-wrapped ctx.plugin((c, cfg) => apply(c, cfg)) fiber must reach ACTIVE (state=2)')
      assert.deepEqual(
        toolsSvc.registrations.getAll().map((entry) => entry.name).sort(),
        ['srpgb_act', 'srpgb_control', 'srpgb_observe', 'srpgb_voice']
      )
      await wrappedFiber.dispose()
      assert.deepEqual(toolsSvc.registrations.getAll(), [], 'wrapped fiber.dispose() must unregister all 4 tools')
      assert.equal(mockNative2.disposed, true)
      assert.deepEqual(cordisErrors, [], `unexpected Cordis internal/error: ${cordisErrors.map(String).join('; ')}`)

      // 缺失 speechToText 服务时报错文案明确指引带作用域官方语音 bundle 与 --with-voice
      await assert.rejects(
        () => transcribeWav({ ctx: {}, wavBytes: new Uint8Array(128), config: { sttProvider: 'sensevoice-local' } }),
        /@deepseek-ai\/dsh-experimental-voice-input-bundle.*install-dsh dsh-tui --with-voice.*speechToText/
      )
    }

    const custom1 = join(sandbox, 'custom-sv-a')
    const custom2 = join(sandbox, 'custom-sv-b')

    const s0 = getVoiceStatus(ctx, {}, env)
    assert.equal(s0.senseVoiceProviderId, 'sensevoice-local')
    assert.equal(s0.senseVoicePathWarning, '')

    const s1 = getVoiceStatus(ctx, { senseVoiceModelPath: custom1 }, env)
    assert.equal(s1.senseVoiceProviderId, 'sensevoice-custom')
    assert.equal(s1.effectiveSenseVoiceModelPath, custom1)
    assert.equal(s1.customModelPathEffective, true)
    assert.equal(s1.senseVoicePathWarning, '')

    const s1Repeat = getVoiceStatus(ctx, { senseVoiceModelPath: custom1 }, env)
    assert.equal(s1Repeat.senseVoiceProviderId, 'sensevoice-custom')
    assert.equal(s1Repeat.customModelPathEffective, true)
    assert.equal(s1Repeat.senseVoicePathWarning, '')

    const s2 = getVoiceStatus(ctx, { senseVoiceModelPath: custom2 }, env)
    assert.equal(s2.senseVoiceProviderId, 'sensevoice-custom')
    assert.equal(s2.effectiveSenseVoiceModelPath, custom2)
    assert.equal(s2.customModelPathEffective, true)
    assert.equal(s2.senseVoicePathWarning, '')

    const sDef = getVoiceStatus(ctx, {}, env)
    assert.equal(sDef.senseVoiceProviderId, 'sensevoice-local')
    assert.equal(ctx.get('speechToText').providers.has('sensevoice-custom'), false)

    const s2Again = getVoiceStatus(ctx, { senseVoiceModelPath: custom2 }, env)
    assert.equal(s2Again.senseVoiceProviderId, 'sensevoice-custom')
    assert.equal(await disposeCustomSenseVoiceProvider(ctx), true)
    assert.equal(ctx.get('speechToText').providers.has('sensevoice-custom'), false)
    assert.equal(await disposeCustomSenseVoiceProvider(ctx), false)
  } finally {
    retireSandboxDir(sandbox)
  }
})

test('S-01 bundled guides & public docs cleanroom verification (both git and no-git cleanroom)', () => {
  const guideFiles = [
    'guides/frosthaven/霜港迷城操作速查指南.md',
    'guides/frosthaven/rules/00-索引.md',
    'guides/frosthaven/rules/01-核心规则.md',
    'guides/frosthaven/rules/02-职业与卡牌速查.md',
    'guides/frosthaven/rules/03-界面与术语对照.md',
    'guides/frosthaven/rules/04-查询与核实.md',
  ]
  const publicDocs = [...guideFiles, 'README.md', 'CHANGELOG.md', 'PATCHES.md']
  const localPathRe = /[A-Za-z]:[\\/](?:AI|Users|Tools|WorkPlaces|Homes|orca)[\\/]/
  const jargonRe = /\bT[0-3]\b|方案\s*[A-D]\b|\bScheme\s+[A-D]\b|\bS-0[0-9]\b|愿望单|点菜单|点验官|子工作树|ponytail-review|ORCA-DISPATCH|Set-HeavyGuard|Test-AppHandoff|Invoke-BotRelay|Bind-BotLite|workflow\.py|release-check\.ps1|@pm-[a-z0-9_-]+|@srpgb-lite|@agy|Needs\s+you/i
  const repoRootResolved = resolve(REPO_ROOT)

  for (const rel of guideFiles) {
    const abs = join(REPO_ROOT, rel)
    assert.equal(existsSync(abs), true, `bundled guide missing: ${rel}`)
    assert.equal(readFileSync(abs).length > 0, true, `bundled guide empty: ${rel}`)
  }

  const mainGuideText = readFileSync(join(REPO_ROOT, guideFiles[0]), 'utf8')
  assert.match(mainGuideText, /## 6\. 配套 `rules\/` 文件夹索引[\s\S]*?```\nguides\/frosthaven\/\n/, 'section 6 directory tree must use guides/frosthaven/')
  assert.equal(mainGuideText.includes('frosthaven-ai-guide/'), false, 'legacy directory tree name frosthaven-ai-guide/ must be replaced')

  for (const rel of publicDocs) {
    const abs = join(REPO_ROOT, rel)
    assert.equal(existsSync(abs), true, `public doc missing: ${rel}`)
    const raw = readFileSync(abs)
    assert.equal(
      raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
      false,
      `UTF-8 BOM forbidden in ${rel}`
    )
    assert.equal(raw.includes(0x0d), false, `CR/CRLF forbidden in ${rel}`)

    const text = raw.toString('utf8')
    assert.equal(localPathRe.test(text), false, `local privacy path leak in ${rel}`)
    const jargonMatch = text.match(jargonRe)
    assert.equal(jargonMatch, null, `internal jargon "${jargonMatch?.[0]}" forbidden in ${rel}`)

    // Strip fenced code blocks and inline code, then verify every relative Markdown link resolves inside repo root
    const stripped = text
      .replace(/(```|~~~)[\s\S]*?\1/g, '')
      .replace(/`[^`\n]*`/g, '')
    const docDir = dirname(abs)
    const linkRe = /\[[^\]]*\]\(([^)]+)\)/g
    let m
    while ((m = linkRe.exec(stripped)) !== null) {
      const rawTarget = m[1].trim()
      const target = rawTarget.startsWith('<') && rawTarget.endsWith('>')
        ? rawTarget.slice(1, -1).trim()
        : rawTarget.split(/\s+/)[0]
      if (!target || /^(?:https?:|mailto:|tel:|data:|#)/i.test(target)) continue
      const cleanTarget = decodeURIComponent(target.split('#', 1)[0].split('?', 1)[0])
      if (!cleanTarget) continue
      const resolvedTarget = resolve(docDir, cleanTarget)
      assert.equal(
        resolvedTarget === repoRootResolved || resolvedTarget.startsWith(repoRootResolved + sep),
        true,
        `relative link escapes root in ${rel}: ${target}`
      )
      assert.equal(existsSync(resolvedTarget), true, `broken relative Markdown link in ${rel}: ${target}`)
    }
  }
})
