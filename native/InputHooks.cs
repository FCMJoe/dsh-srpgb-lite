using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;

namespace SrpgbNative
{
    internal static class InputHooks
    {
        private static int _armed = 0;
        private static int _sessionActive = 0;
        private static volatile int _mousePreempt = 0;
        private static volatile int _defaultHoverMs = 70;
        private static volatile int _steadyWaitGate = 1;
        private static int _pttHeld = 0;
        private static int _pureModSuppressed = 0;
        private static int _swallowUpVk = 0;
        private static int _swallowUpModMask = 0;
        private static int _swallowUpMouseX = 0;
        private static long _lastTakeoverHotkeyMs = 0;
        private static long _lastPetHotkeyMs = 0;
        private static long _lastEscHotkeyMs = 0;

        private static ModifierState _modState;
        private static readonly object CaptureLock = new object();
        private static ModifierState _capHeldMods;
        private static ModifierState _capPeakMods;
        private static int _capFirstModVk = 0;
        private static bool _capNonModPressed = false;

        internal static int Injecting = 0;
        internal static int LeftMouseHeld = 0;
        internal static int RightMouseHeld = 0;
        private static volatile int _mouseThresholdPx = 150;
        private static int _anchorMouseX = 0;
        private static int _anchorMouseY = 0;
        private static int _hasMouseAnchor = 0;
        private static long _anchorWindowStartMs = 0;
        private static long _mouseGraceUntilMs = 0;

        private static int _petVisible = 0;
        private static int _annotateInteractive = 0;
        private static Rectangle _petScreenBounds = Rectangle.Empty;
        private static readonly object PetBoundsLock = new object();

        private static IntPtr _kbHook = IntPtr.Zero;
        private static IntPtr _msHook = IntPtr.Zero;
        private static Win32Interop.LowLevelProc _kbProc;
        private static Win32Interop.LowLevelProc _msProc;
        private static uint _hookThreadId = 0;

        internal static readonly HashSet<ushort> ExtendedKeys = new HashSet<ushort>
        {
            0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C
        };

        internal static bool IsArmed { get { return Volatile.Read(ref _armed) == 1; } }
        internal static bool IsSessionActive { get { return Volatile.Read(ref _sessionActive) == 1; } }
        internal static bool IsMousePreempt { get { return _mousePreempt == 1; } }
        internal static int DefaultHoverMs { get { return _defaultHoverMs; } }
        internal static bool SteadyWaitGate { get { return _steadyWaitGate == 1; } }

        internal static void Start()
        {
            var hookReady = new ManualResetEventSlim(false);
            var hookThread = new Thread(() => RunHookLoop(hookReady))
            {
                IsBackground = true,
                Name = "SrpgbHookLoop"
            };
            hookThread.Start();
            hookReady.Wait(1500);
        }

        private static void RunHookLoop(ManualResetEventSlim ready)
        {
            _hookThreadId = Win32Interop.GetCurrentThreadId();
            _kbProc = KeyboardHookCallback;
            _msProc = MouseHookCallback;
            IntPtr hMod = Win32Interop.GetModuleHandle(null);
            _kbHook = Win32Interop.SetWindowsHookEx(Win32Interop.WH_KEYBOARD_LL, _kbProc, hMod, 0);
            _msHook = Win32Interop.SetWindowsHookEx(Win32Interop.WH_MOUSE_LL, _msProc, hMod, 0);
            ready.Set();

            Win32Interop.MSG msg;
            while (Win32Interop.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }

            if (_kbHook != IntPtr.Zero) { Win32Interop.UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
            if (_msHook != IntPtr.Zero) { Win32Interop.UnhookWindowsHookEx(_msHook); _msHook = IntPtr.Zero; }
        }

        internal static void DisarmAll()
        {
            Interlocked.Exchange(ref _armed, 0);
            Interlocked.Exchange(ref _sessionActive, 0);
            SetPttCaptureMode(false);
            ResetPttHeld(false);
        }

        internal static void UnhookAndStop()
        {
            if (_kbHook != IntPtr.Zero) { Win32Interop.UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
            if (_msHook != IntPtr.Zero) { Win32Interop.UnhookWindowsHookEx(_msHook); _msHook = IntPtr.Zero; }
            if (_hookThreadId != 0)
            {
                Win32Interop.PostThreadMessage(_hookThreadId, Win32Interop.WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            }
        }

        internal static void UpdatePetBounds(bool visible, Rectangle rect)
        {
            Interlocked.Exchange(ref _petVisible, visible ? 1 : 0);
            lock (PetBoundsLock) { _petScreenBounds = visible ? rect : Rectangle.Empty; }
        }

        internal static Rectangle GetPetScreenBounds()
        {
            if (Volatile.Read(ref _petVisible) == 0) return Rectangle.Empty;
            lock (PetBoundsLock) { return _petScreenBounds; }
        }

        internal static void SetAnnotateInteractive(bool active)
        {
            Interlocked.Exchange(ref _annotateInteractive, active ? 1 : 0);
        }

        private static int ResetCaptureState(bool preserveSwallowMask)
        {
            int mask = 0;
            lock (CaptureLock)
            {
                if (preserveSwallowMask) mask = _capHeldMods.ToBitMask();
                _capHeldMods = default(ModifierState);
                _capPeakMods = default(ModifierState);
                _capFirstModVk = 0;
                _capNonModPressed = false;
            }
            if (preserveSwallowMask && mask != 0)
            {
                Interlocked.Exchange(ref _swallowUpModMask, Volatile.Read(ref _swallowUpModMask) | mask);
            }
            return mask;
        }

        internal static void SetPttCaptureMode(bool active)
        {
            if (active)
            {
                ResetPttHeld(true);
                ResetCaptureState(false);
            }
            else
            {
                ResetCaptureState(true);
            }
            PttKeyMapper.SetCapturing(active);
        }

        internal static void ResetPttHeld(bool emitIfChanged)
        {
            Interlocked.Exchange(ref _pureModSuppressed, 0);
            if (Interlocked.Exchange(ref _pttHeld, 0) == 1)
            {
                NativeMicController.SetPttHeld(false);
                if (emitIfChanged)
                {
                    EmitPttState(false, PttKeyMapper.CurrentPttKey, false, null);
                }
            }
        }

        internal static void ResetMouseAnchorAfterInject(int graceMs)
        {
            _hasMouseAnchor = 0;
            long until = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + graceMs;
            if (until > _mouseGraceUntilMs) _mouseGraceUntilMs = until;
        }

        internal static Dictionary<string, object> HandleArmGuard(Dictionary<string, object> req)
        {
            _mouseThresholdPx = Math.Max(40, JsonRpcProtocol.GetInt(req, "mouseThresholdPx", 150));
            _mousePreempt = JsonRpcProtocol.GetBool(req, "mousePreempt", false) ? 1 : 0;
            _defaultHoverMs = Math.Max(10, Math.Min(500, JsonRpcProtocol.GetInt(req, "hoverMs", _defaultHoverMs)));
            _steadyWaitGate = JsonRpcProtocol.GetBool(req, "steadyWaitGate", true) ? 1 : 0;
            _hasMouseAnchor = 0;
            _mouseGraceUntilMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(0, JsonRpcProtocol.GetInt(req, "graceMs", 600));
            Interlocked.Exchange(ref _sessionActive, 1);
            Interlocked.Exchange(ref _armed, 1);
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "armed", true },
                { "mousePreempt", _mousePreempt == 1 },
                { "hoverMs", _defaultHoverMs }
            };
        }

        internal static Dictionary<string, object> HandleDisarmGuard(Dictionary<string, object> req)
        {
            Interlocked.Exchange(ref _armed, 0);
            if (JsonRpcProtocol.GetBool(req, "endSession", false))
            {
                Interlocked.Exchange(ref _sessionActive, 0);
            }
            _hasMouseAnchor = 0;
            ReleaseAllInputs();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "armed", false },
                { "sessionActive", Volatile.Read(ref _sessionActive) == 1 }
            };
        }

        internal static Dictionary<string, object> HandleSessionState(Dictionary<string, object> req)
        {
            Interlocked.Exchange(ref _sessionActive, JsonRpcProtocol.GetBool(req, "active", false) ? 1 : 0);
            if (req.ContainsKey("mousePreempt")) _mousePreempt = JsonRpcProtocol.GetBool(req, "mousePreempt", false) ? 1 : 0;
            if (req.ContainsKey("hoverMs")) _defaultHoverMs = Math.Max(10, Math.Min(500, JsonRpcProtocol.GetInt(req, "hoverMs", 70)));
            if (req.ContainsKey("steadyWaitGate")) _steadyWaitGate = JsonRpcProtocol.GetBool(req, "steadyWaitGate", true) ? 1 : 0;
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "sessionActive", Volatile.Read(ref _sessionActive) == 1 },
                { "mousePreempt", _mousePreempt == 1 },
                { "hoverMs", _defaultHoverMs }
            };
        }

        private static void EmitPttState(bool active, string keyName, bool cancelled, string reason)
        {
            var payload = new Dictionary<string, object>
            {
                { "event", "ptt_state" },
                { "active", active },
                { "held", active },
                { "cancelled", cancelled },
                { "key", keyName },
                { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
            };
            if (!string.IsNullOrEmpty(reason))
            {
                payload["reason"] = reason;
            }
            JsonRpcProtocol.Emit(payload);
        }

        private static void StartPttHeld(string keyName)
        {
            if (Interlocked.CompareExchange(ref _pttHeld, 1, 0) == 0)
            {
                NativeMicController.SetPttHeld(true);
                EmitPttState(true, keyName, false, null);
            }
        }

        private static void StopPttHeld(string keyName, bool cancelled, string reason)
        {
            if (Interlocked.CompareExchange(ref _pttHeld, 0, 1) == 1)
            {
                NativeMicController.SetPttHeld(false);
                EmitPttState(false, keyName, cancelled, reason);
            }
        }

        private static void CompleteCapturedPttKey(string newKey)
        {
            string canonical;
            if (!PttKeyMapper.TrySetPttKey(newKey, out canonical)) return;
            PttKeyMapper.SetCapturing(false);
            ResetPttHeld(false);
            JsonRpcProtocol.Emit(new Dictionary<string, object>
            {
                { "event", "pet_action" },
                { "action", "set_ptt_key" },
                { "pttKey", canonical },
                { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
            });
        }

        private static void SyncModGroup(ref bool left, ref bool right, int eventModVk, int lVk, int rVk, int anyVk)
        {
            bool lDown = (Win32Interop.GetAsyncKeyState(lVk) & 0x8000) != 0;
            bool rDown = (Win32Interop.GetAsyncKeyState(rVk) & 0x8000) != 0;
            bool anyDown = (Win32Interop.GetAsyncKeyState(anyVk) & 0x8000) != 0;
            if (eventModVk != lVk) left = (lDown || rDown || anyDown) && (lDown || (anyDown && !rDown && left));
            if (eventModVk != rVk) right = (lDown || rDown || anyDown) && (rDown || (anyDown && !lDown && right));
        }

        private static void SyncRuntimeModifiers(int eventModVk, bool eventIsDown)
        {
            SyncModGroup(ref _modState.LCtrl, ref _modState.RCtrl, eventModVk, 0xA2, 0xA3, Win32Interop.VK_CONTROL);
            SyncModGroup(ref _modState.LAlt, ref _modState.RAlt, eventModVk, 0xA4, 0xA5, Win32Interop.VK_MENU);
            SyncModGroup(ref _modState.LShift, ref _modState.RShift, eventModVk, 0xA0, 0xA1, Win32Interop.VK_SHIFT);
            if (eventModVk != 0) _modState.SetVk(eventModVk, eventIsDown);
        }

        private static void HandleKeyboardCapture(uint vkCode, int normModVk, bool isDown, bool isUp)
        {
            if (isDown && vkCode == Win32Interop.VK_ESCAPE)
            {
                Interlocked.Exchange(ref _swallowUpVk, Win32Interop.VK_ESCAPE);
                ResetCaptureState(true);
                PttKeyMapper.SetCapturing(false);
                return;
            }

            if (normModVk != 0)
            {
                string commitCandidate = null;
                string nextPreview = null;
                lock (CaptureLock)
                {
                    if (isDown)
                    {
                        if (!_capHeldMods.AnyPressed) { _capPeakMods = default(ModifierState); _capFirstModVk = normModVk; _capNonModPressed = false; }
                        _capHeldMods.SetVk(normModVk, true);
                        _capPeakMods.SetVk(normModVk, true);
                        if (_capFirstModVk == 0) _capFirstModVk = normModVk;
                        string cand = PttKeyMapper.BuildPureModifierCaptureCandidate(_capPeakMods, _capFirstModVk);
                        if (!string.IsNullOrEmpty(cand)) nextPreview = "● 松手绑 " + cand + " 或继续加键...";
                    }
                    else if (isUp)
                    {
                        _capHeldMods.SetVk(normModVk, false);
                        if (!_capHeldMods.AnyPressed)
                        {
                            if (!_capNonModPressed && _capPeakMods.AnyPressed)
                                commitCandidate = PttKeyMapper.BuildPureModifierCaptureCandidate(_capPeakMods, _capFirstModVk);
                            _capPeakMods = default(ModifierState);
                            _capFirstModVk = 0;
                            _capNonModPressed = false;
                        }
                    }
                }
                if (!string.IsNullOrEmpty(commitCandidate)) CompleteCapturedPttKey(commitCandidate);
                else if (nextPreview != null) PttKeyMapper.SetCapturePreview(nextPreview);
                return;
            }

            if (!isDown) return;

            ModifierState heldSnapshot;
            lock (CaptureLock) { heldSnapshot = _capHeldMods; _capNonModPressed = true; }

            string trigKey;
            int trigCode;
            bool knownTrigger = PttKeyMapper.TryFromVk(vkCode, out trigKey, out trigCode);
            if (!knownTrigger && vkCode == 0x2E) { trigKey = "Delete"; knownTrigger = true; }
            if (!knownTrigger) return;

            string candidate = PttKeyMapper.BuildCaptureCandidate(heldSnapshot, trigKey);
            PttKeySpec parsedSpec;
            string parseErr;
            if (PttKeyMapper.TryParseSpec(candidate, out parsedSpec, out parseErr))
            {
                Interlocked.Exchange(ref _swallowUpVk, (int)vkCode);
                ResetCaptureState(true);
                CompleteCapturedPttKey(parsedSpec.Canonical);
            }
            else
            {
                PttKeyMapper.SetCapturePreview("● " + candidate + " 冲突，请重按");
            }
        }

        private static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && Volatile.Read(ref Injecting) == 0)
            {
                int msg = wParam.ToInt32();
                bool isDown = (msg == Win32Interop.WM_KEYDOWN || msg == Win32Interop.WM_SYSKEYDOWN);
                bool isUp = (msg == Win32Interop.WM_KEYUP || msg == Win32Interop.WM_SYSKEYUP);
                if (isDown || isUp)
                {
                    var info = (Win32Interop.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Win32Interop.KBDLLHOOKSTRUCT));
                    if (info.dwExtraInfo != Win32Interop.SKYD_EXTRA_TAG)
                    {
                        int normModVk = PttKeyMapper.NormalizeModifierVk(info.vkCode, info.flags);

                        // A. 吞掉上一笔已吞按下事件的配对松开（先确保停麦防卡麦）
                        if (isUp && normModVk != 0)
                        {
                            int bit = ModifierState.VkToBit(normModVk);
                            int mask = Volatile.Read(ref _swallowUpModMask);
                            if (bit != 0 && (mask & bit) != 0)
                            {
                                Interlocked.Exchange(ref _swallowUpModMask, mask & ~bit);
                                _modState.SetVk(normModVk, false);
                                if (!_modState.AnyPressed) Interlocked.Exchange(ref _pureModSuppressed, 0);
                                return new IntPtr(1);
                            }
                        }

                        int swallowVk = Volatile.Read(ref _swallowUpVk);
                        if (swallowVk != 0 && info.vkCode == (uint)swallowVk)
                        {
                            if (isUp)
                            {
                                Interlocked.Exchange(ref _swallowUpVk, 0);
                                PttKeySpec curSpec = PttKeyMapper.CurrentSpec;
                                if (!curSpec.IsPureModifier && curSpec.TriggerCode == (int)info.vkCode)
                                {
                                    StopPttHeld(curSpec.Canonical, false, null);
                                }
                                return new IntPtr(1);
                            }
                            if (isDown && !PttKeyMapper.CapturingPttKey)
                            {
                                return new IntPtr(1);
                            }
                        }

                        // 0. 桌宠无焦点「点按录键」捕获态（支持单键、修饰组合键、纯多修饰键松手确认，Esc 取消）
                        if (PttKeyMapper.CapturingPttKey)
                        {
                            HandleKeyboardCapture(info.vkCode, normModVk, isDown, isUp);
                            return new IntPtr(1);
                        }

                        // 同步运行时修饰键物理状态（含 GetAsyncKeyState 兜底防卡死）
                        SyncRuntimeModifiers(normModVk, isDown);
                        if (!_modState.AnyPressed)
                        {
                            Interlocked.Exchange(ref _pureModSuppressed, 0);
                        }

                        // 1. 按住说话（PTT）运行时状态机：精确修饰匹配、任一组成键松开即停麦、纯修饰键第三键自动作废
                        if (NativeMicController.CurrentMode == "ptt")
                        {
                            PttKeySpec spec = PttKeyMapper.CurrentSpec;
                            if (spec.IsPureModifier)
                            {
                                if (isDown)
                                {
                                    if (normModVk != 0 && spec.ContainsModifierVk(normModVk))
                                    {
                                        if (Volatile.Read(ref _pureModSuppressed) == 0 && spec.MatchesModifiers(_modState))
                                        {
                                            StartPttHeld(spec.Canonical);
                                        }
                                    }
                                    else if (Volatile.Read(ref _pttHeld) == 1)
                                    {
                                        Interlocked.Exchange(ref _pureModSuppressed, 1);
                                        StopPttHeld(spec.Canonical, true, "chord_continuation");
                                    }
                                }
                                else if (isUp)
                                {
                                    if (Volatile.Read(ref _pttHeld) == 1 && !spec.MatchesModifiers(_modState))
                                    {
                                        StopPttHeld(spec.Canonical, false, null);
                                    }
                                }
                            }
                            else if (normModVk != 0)
                            {
                                if (isUp && Volatile.Read(ref _pttHeld) == 1 && !spec.MatchesModifiers(_modState))
                                {
                                    StopPttHeld(spec.Canonical, false, null);
                                }
                            }
                            else if (spec.TriggerCode > 0 && info.vkCode == (uint)spec.TriggerCode)
                            {
                                if (isDown && spec.MatchesModifiers(_modState))
                                {
                                    StartPttHeld(spec.Canonical);
                                    if (spec.UsesCapsLock || spec.IsCombo)
                                    {
                                        Interlocked.Exchange(ref _swallowUpVk, (int)info.vkCode);
                                        return new IntPtr(1);
                                    }
                                }
                                else if (isUp && Volatile.Read(ref _pttHeld) == 1)
                                {
                                    StopPttHeld(spec.Canonical, false, null);
                                }
                            }
                        }

                        if (isDown)
                        {
                            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                            bool ctrlDown = _modState.AnyCtrl || (Win32Interop.GetAsyncKeyState(Win32Interop.VK_CONTROL) & 0x8000) != 0;
                            bool altDown = _modState.AnyAlt || (Win32Interop.GetAsyncKeyState(Win32Interop.VK_MENU) & 0x8000) != 0;
                            bool shiftDown = _modState.AnyShift || (Win32Interop.GetAsyncKeyState(Win32Interop.VK_SHIFT) & 0x8000) != 0;

                            // 2. Ctrl+Alt+A 全局挂起接管 / 续打
                            if (info.vkCode == Win32Interop.VK_A && ctrlDown && altDown)
                            {
                                if (nowMs - _lastTakeoverHotkeyMs >= 260)
                                {
                                    _lastTakeoverHotkeyMs = nowMs;
                                    if (Interlocked.Exchange(ref _armed, 0) == 1)
                                    {
                                        _hasMouseAnchor = 0;
                                        ThreadPool.QueueUserWorkItem(_ => ReleaseAllInputs());
                                    }
                                    JsonRpcProtocol.Emit(new Dictionary<string, object>
                                    {
                                        { "event", "toggle_takeover" },
                                        { "hotkey", "ctrl+alt+a" },
                                        { "ts", nowMs }
                                    });
                                }
                                return Win32Interop.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                            }

                            // 2b. Ctrl+Alt+P 全局切换桌宠本体显隐（持久化开关，后台语音照常工作）
                            if (info.vkCode == Win32Interop.VK_P && ctrlDown && altDown)
                            {
                                if (nowMs - _lastPetHotkeyMs >= 260)
                                {
                                    _lastPetHotkeyMs = nowMs;
                                    JsonRpcProtocol.Emit(new Dictionary<string, object>
                                    {
                                        { "event", "toggle_pet" },
                                        { "hotkey", "ctrl+alt+p" },
                                        { "ts", nowMs }
                                    });
                                }
                                return Win32Interop.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                            }

                            if (Volatile.Read(ref _annotateInteractive) == 1 && info.vkCode == Win32Interop.VK_ESCAPE)
                            {
                                try { if (Program.OverlayHost != null) Program.OverlayHost.Clear("annotation"); } catch { }
                                return Win32Interop.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                            }

                            // 3. 任意时刻（含批次间主会话思考期）按 Esc 均在 <1s 内触发急停与 agent.cancel（不吞键）
                            if (info.vkCode == Win32Interop.VK_ESCAPE && Program.Running == 1)
                            {
                                if (nowMs - _lastEscHotkeyMs >= 180)
                                {
                                    _lastEscHotkeyMs = nowMs;
                                    Interlocked.Exchange(ref _armed, 0);
                                    Interlocked.Exchange(ref _sessionActive, 0);
                                    _hasMouseAnchor = 0;
                                    ThreadPool.QueueUserWorkItem(_ =>
                                    {
                                        try { NativeTtsController.Stop(true); } catch { }
                                        ReleaseAllInputs();
                                    });
                                    JsonRpcProtocol.Emit(new Dictionary<string, object>
                                    {
                                        { "event", "preempt" },
                                        { "reason", "esc_abort" },
                                        { "ts", nowMs }
                                    });
                                }
                            }
                            else if (Volatile.Read(ref _armed) == 1 && info.vkCode == Win32Interop.VK_SPACE && ctrlDown && shiftDown)
                            {
                                TriggerPreempt("hotkey_abort");
                            }
                        }
                    }
                }
            }
            return Win32Interop.CallNextHookEx(_kbHook, nCode, wParam, lParam);
        }

        private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && Volatile.Read(ref Injecting) == 0)
            {
                int msg = wParam.ToInt32();
                if (msg == Win32Interop.WM_XBUTTONDOWN || msg == Win32Interop.WM_XBUTTONUP)
                {
                    var xinfo = (Win32Interop.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Win32Interop.MSLLHOOKSTRUCT));
                    if (xinfo.dwExtraInfo != Win32Interop.SKYD_EXTRA_TAG)
                    {
                        int xBtn = (int)((xinfo.mouseData >> 16) & 0xFFFF);
                        int mouseCode = (xBtn == Win32Interop.XBUTTON1) ? PttKeyMapper.MouseX1Code : (xBtn == Win32Interop.XBUTTON2 ? PttKeyMapper.MouseX2Code : 0);
                        string mouseKey = (xBtn == Win32Interop.XBUTTON1) ? "MouseX1" : (xBtn == Win32Interop.XBUTTON2 ? "MouseX2" : null);

                        int swallowMouseX = Volatile.Read(ref _swallowUpMouseX);
                        if (msg == Win32Interop.WM_XBUTTONUP && swallowMouseX != 0 && xBtn == swallowMouseX)
                        {
                            Interlocked.Exchange(ref _swallowUpMouseX, 0);
                            PttKeySpec curSpec = PttKeyMapper.CurrentSpec;
                            if (!curSpec.IsPureModifier && curSpec.TriggerCode == mouseCode)
                            {
                                StopPttHeld(curSpec.Canonical, false, null);
                            }
                            return new IntPtr(1);
                        }

                        if (PttKeyMapper.CapturingPttKey && mouseKey != null)
                        {
                            if (msg == Win32Interop.WM_XBUTTONDOWN)
                            {
                                ModifierState heldSnapshot;
                                lock (CaptureLock)
                                {
                                    heldSnapshot = _capHeldMods;
                                    _capNonModPressed = true;
                                }
                                string candidate = PttKeyMapper.BuildCaptureCandidate(heldSnapshot, mouseKey);
                                PttKeySpec parsedSpec;
                                string parseErr;
                                if (PttKeyMapper.TryParseSpec(candidate, out parsedSpec, out parseErr))
                                {
                                    Interlocked.Exchange(ref _swallowUpMouseX, xBtn);
                                    ResetCaptureState(true);
                                    CompleteCapturedPttKey(parsedSpec.Canonical);
                                }
                                else
                                {
                                    PttKeyMapper.SetCapturePreview("● " + candidate + " 冲突，请重按");
                                }
                            }
                            return new IntPtr(1);
                        }

                        if (NativeMicController.CurrentMode == "ptt")
                        {
                            SyncRuntimeModifiers(0, false);
                            PttKeySpec spec = PttKeyMapper.CurrentSpec;
                            if (spec.IsPureModifier)
                            {
                                if (msg == Win32Interop.WM_XBUTTONDOWN && Volatile.Read(ref _pttHeld) == 1)
                                {
                                    Interlocked.Exchange(ref _pureModSuppressed, 1);
                                    StopPttHeld(spec.Canonical, true, "chord_continuation");
                                }
                            }
                            else if (mouseCode != 0 && spec.TriggerCode == mouseCode)
                            {
                                if (msg == Win32Interop.WM_XBUTTONDOWN && spec.MatchesModifiers(_modState))
                                {
                                    StartPttHeld(spec.Canonical);
                                    Interlocked.Exchange(ref _swallowUpMouseX, xBtn);
                                    return new IntPtr(1);
                                }
                                if (msg == Win32Interop.WM_XBUTTONUP && Volatile.Read(ref _pttHeld) == 1)
                                {
                                    StopPttHeld(spec.Canonical, false, null);
                                    return new IntPtr(1);
                                }
                            }
                        }
                    }
                }

                if (_mousePreempt == 0)
                {
                    return Win32Interop.CallNextHookEx(_msHook, nCode, wParam, lParam);
                }

                if (Volatile.Read(ref _armed) == 1 && (msg == Win32Interop.WM_MOUSEMOVE || msg == Win32Interop.WM_LBUTTONDOWN || msg == Win32Interop.WM_RBUTTONDOWN))
                {
                    var info = (Win32Interop.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Win32Interop.MSLLHOOKSTRUCT));
                    if (info.dwExtraInfo != Win32Interop.SKYD_EXTRA_TAG)
                    {
                        if (Volatile.Read(ref _annotateInteractive) == 1) return Win32Interop.CallNextHookEx(_msHook, nCode, wParam, lParam);
                        if (Volatile.Read(ref _petVisible) == 1)
                        {
                            Rectangle pb;
                            lock (PetBoundsLock) { pb = _petScreenBounds; }
                            if (pb.Contains(info.pt.x, info.pt.y)) return Win32Interop.CallNextHookEx(_msHook, nCode, wParam, lParam);
                        }
                        long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        if (nowMs < _mouseGraceUntilMs)
                        {
                            _hasMouseAnchor = 0;
                            return Win32Interop.CallNextHookEx(_msHook, nCode, wParam, lParam);
                        }
                        if (msg == Win32Interop.WM_LBUTTONDOWN || msg == Win32Interop.WM_RBUTTONDOWN)
                        {
                            TriggerPreempt("physical_mouse_takeover");
                        }
                        else if (msg == Win32Interop.WM_MOUSEMOVE)
                        {
                            if (_hasMouseAnchor == 0 || (nowMs - _anchorWindowStartMs) > 650)
                            {
                                _anchorMouseX = info.pt.x;
                                _anchorMouseY = info.pt.y;
                                _anchorWindowStartMs = nowMs;
                                _hasMouseAnchor = 1;
                            }
                            else
                            {
                                int dx = info.pt.x - _anchorMouseX;
                                int dy = info.pt.y - _anchorMouseY;
                                int th = _mouseThresholdPx;
                                if (dx * dx + dy * dy >= th * th) TriggerPreempt("physical_mouse_takeover");
                            }
                        }
                    }
                }
            }
            return Win32Interop.CallNextHookEx(_msHook, nCode, wParam, lParam);
        }

        internal static void ReleaseAllInputs()
        {
            Interlocked.Exchange(ref Injecting, 1);
            try
            {
                var list = new List<Win32Interop.INPUT>();
                ushort[] mods = { 0x11, 0x10, 0x12, 0x5B, 0x5C };
                foreach (ushort vk in mods)
                {
                    if ((Win32Interop.GetAsyncKeyState(vk) & 0x8000) != 0)
                    {
                        var u = new Win32Interop.INPUT { type = Win32Interop.INPUT_KEYBOARD };
                        u.u.ki.wVk = vk;
                        u.u.ki.dwFlags = Win32Interop.KEYEVENTF_KEYUP | (ExtendedKeys.Contains(vk) ? Win32Interop.KEYEVENTF_EXTENDEDKEY : 0u);
                        u.u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                        list.Add(u);
                    }
                }
                if (Interlocked.Exchange(ref LeftMouseHeld, 0) == 1)
                {
                    var mu = new Win32Interop.INPUT { type = Win32Interop.INPUT_MOUSE };
                    mu.u.mi.dwFlags = Win32Interop.MOUSEEVENTF_LEFTUP;
                    mu.u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    list.Add(mu);
                }
                if (Interlocked.Exchange(ref RightMouseHeld, 0) == 1)
                {
                    var mu = new Win32Interop.INPUT { type = Win32Interop.INPUT_MOUSE };
                    mu.u.mi.dwFlags = Win32Interop.MOUSEEVENTF_RIGHTUP;
                    mu.u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    list.Add(mu);
                }
                if (list.Count > 0)
                {
                    Win32Interop.SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(Win32Interop.INPUT)));
                }
            }
            catch { }
            finally
            {
                Interlocked.Exchange(ref Injecting, 0);
            }
        }

        internal static void TriggerPreempt(string reason)
        {
            if (Interlocked.Exchange(ref _armed, 0) == 1)
            {
                _hasMouseAnchor = 0;
                ThreadPool.QueueUserWorkItem(_ => ReleaseAllInputs());
                JsonRpcProtocol.Emit(new Dictionary<string, object>
                {
                    { "event", "preempt" },
                    { "reason", reason },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
            }
        }
    }
}
