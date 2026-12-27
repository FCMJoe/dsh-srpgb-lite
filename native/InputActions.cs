using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace SrpgbNative
{
    internal static class InputActions
    {
        private static readonly Dictionary<string, ushort> KeyMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "enter", 0x0D }, { "return", 0x0D }, { "esc", 0x1B }, { "escape", 0x1B },
            { "tab", 0x09 }, { "space", 0x20 }, { "backspace", 0x08 }, { "bs", 0x08 },
            { "delete", 0x2E }, { "del", 0x2E }, { "insert", 0x2D }, { "ins", 0x2D },
            { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pgup", 0x21 },
            { "pagedown", 0x22 }, { "pgdn", 0x22 },
            { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
            { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "shift", 0x10 },
            { "win", 0x5B }, { "meta", 0x5B }, { "cmd", 0x5B },
            { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 },
            { "f5", 0x74 }, { "f6", 0x75 }, { "f7", 0x76 }, { "f8", 0x77 },
            { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B },
            { "f13", 0x7C }, { "f14", 0x7D }, { "f15", 0x7E }, { "f16", 0x7F },
            { "f17", 0x80 }, { "f18", 0x81 }, { "f19", 0x82 }, { "f20", 0x83 },
            { "f21", 0x84 }, { "f22", 0x85 }, { "f23", 0x86 }, { "f24", 0x87 },
            { "minus", 0xBD }, { "-", 0xBD }, { "plus", 0xBB }, { "=", 0xBB }, { "+", 0xBB },
            { "capslock", 0x14 }, { "numlock", 0x90 }, { "scrolllock", 0x91 },
            { "printscreen", 0x2C }, { "prtsc", 0x2C }, { "apps", 0x5D }, { "menu", 0x5D }, { "pause", 0x13 },
            { "/", 0xBF }, { ".", 0xBE }, { ",", 0xBC }, { ";", 0xBA },
            { "[", 0xDB }, { "]", 0xDD }, { "\\", 0xDC }, { "'", 0xDE }, { "`", 0xC0 }
        };

        internal static Dictionary<string, object> HandleAction(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            int expectedGen = JsonRpcProtocol.GetInt(req, "expectedFrameGen", 0);
            if (expectedGen > 0 && expectedGen != ScreenCapture.CurrentFrameGen)
            {
                return new Dictionary<string, object>
                {
                    { "ok", false }, { "error", "stale_frame_gen" }, { "currentFrameGen", ScreenCapture.CurrentFrameGen }
                };
            }

            if (ScreenCapture.LastMonitorBounds.IsEmpty)
            {
                IntPtr fg; string t, p;
                ScreenCapture.ResolveTargetScreen(out fg, out t, out p);
            }

            string action = JsonRpcProtocol.GetString(req, "action", "");
            var staleErr = CheckStaleFrame(req, action);
            if (staleErr != null) return staleErr;

            int appliedHoverMs = 0;
            Interlocked.Exchange(ref InputHooks.Injecting, 1);
            try
            {
                switch (action)
                {
                    case "move":
                        MoveNorm(JsonRpcProtocol.GetInt(req, "x", 500), JsonRpcProtocol.GetInt(req, "y", 500));
                        break;

                    case "mouse_down":
                    case "mouse_up":
                        HandleMouseHold(req, action == "mouse_down");
                        break;

                    case "click":
                    case "double_click":
                    case "right_click":
                    case "middle_click":
                        appliedHoverMs = HandleMouseClick(req, action);
                        break;

                    case "select_option":
                    {
                        string selMethod, selMatched;
                        UiaInspector.TrySelectDropdownOption(
                            JsonRpcProtocol.GetInt(req, "x", -1),
                            JsonRpcProtocol.GetInt(req, "y", -1),
                            JsonRpcProtocol.GetString(req, "option", ""),
                            ScreenCapture.LastMonitorBounds,
                            out selMethod, out selMatched);
                        break;
                    }

                    case "drag":
                        HandleDrag(req);
                        break;

                    case "scroll":
                        HandleScroll(req);
                        break;

                    case "switch_window":
                        return HandleSwitchWindow(req, sw);

                    case "type_delta":
                    {
                        string text = JsonRpcProtocol.GetString(req, "text", "");
                        if (!string.IsNullOrEmpty(text)) TextInputHelper.SendTextRobust(text, false, 50);
                        break;
                    }

                    case "type":
                    {
                        string text = JsonRpcProtocol.GetString(req, "text", "");
                        bool pressEnter = JsonRpcProtocol.GetBool(req, "enter", false);
                        if (!string.IsNullOrEmpty(text)) TextInputHelper.SendTextRobust(text, pressEnter, 65);
                        else if (pressEnter) TextInputHelper.SendEnterWithoutIme();
                        break;
                    }

                    case "key":
                    {
                        var keyErr = HandleKeyAction(req);
                        if (keyErr != null) return keyErr;
                        break;
                    }

                    case "wait":
                        return HandleWait(req, sw);

                    default:
                        return new Dictionary<string, object> { { "ok", false }, { "error", "unknown action: " + action } };
                }
                InputHooks.ResetMouseAnchorAfterInject(120);
            }
            finally
            {
                Interlocked.Exchange(ref InputHooks.Injecting, 0);
            }

            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "action", action },
                { "hoverMs", appliedHoverMs },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        private static Dictionary<string, object> CheckStaleFrame(Dictionary<string, object> req, string action)
        {
            long captureTs = JsonRpcProtocol.GetLong(req, "captureTs", 0);
            int maxStaleMs = JsonRpcProtocol.GetInt(req, "maxStaleMs", 0);
            if (captureTs <= 0 || maxStaleMs <= 0) return null;
            if (action != "click" && action != "double_click" && action != "right_click" && action != "drag") return null;

            long ageMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - captureTs;
            if (ageMs <= maxStaleMs || ScreenCapture.LastMonitorBounds.IsEmpty) return null;

            if (ScreenImaging.HasLastCaptureFgHash && ScreenImaging.LastCaptureFgHwnd != IntPtr.Zero)
            {
                IntPtr curFg = Win32Interop.GetForegroundWindow();
                if (curFg == IntPtr.Zero || curFg != ScreenImaging.LastCaptureFgHwnd)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false }, { "error", "stale_frame_changed" },
                        { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_changed" }
                    };
                }
                Rectangle curPhys = Rectangle.Intersect(ScreenCapture.LastMonitorBounds, Win32Interop.GetVisibleWindowRect(curFg));
                if (!ScreenImaging.RectsClose(curPhys, ScreenImaging.LastCaptureFgPhysRect, 2))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false }, { "error", "stale_frame_changed" },
                        { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_moved_or_resized" }
                    };
                }
                ulong curFgHash;
                using (var fgSmall = ScreenCapture.CaptureScaledGdi(curPhys, 64)) curFgHash = ScreenImaging.ComputeDHash(fgSmall);
                int fgDiff = ScreenImaging.HammingDistance(ScreenImaging.LastCaptureFgDHash, curFgHash);
                if (fgDiff >= 12)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false }, { "error", "stale_frame_changed" },
                        { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_content_changed" },
                        { "fgHammingDiff", fgDiff }, { "hammingDiff", fgDiff }
                    };
                }
            }
            else
            {
                ulong curHash;
                using (var small = ScreenCapture.CaptureScaledGdi(ScreenCapture.LastMonitorBounds, 64)) curHash = ScreenImaging.ComputeDHash(small);
                int diff = ScreenImaging.HasLastDHash ? ScreenImaging.HammingDistance(ScreenImaging.LastDHash, curHash) : 0;
                if (diff >= 14)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false }, { "error", "stale_frame_changed" }, { "ageMs", ageMs }, { "hammingDiff", diff }
                    };
                }
            }
            return null;
        }

        private static void HandleMouseHold(Dictionary<string, object> req, bool isDown)
        {
            int x = JsonRpcProtocol.GetInt(req, "x", -1);
            int y = JsonRpcProtocol.GetInt(req, "y", -1);
            if (x >= 0 && y >= 0) MoveNorm(x, y);
            bool isRight = JsonRpcProtocol.GetString(req, "button", "left").Equals("right", StringComparison.OrdinalIgnoreCase);
            if (isRight)
            {
                Interlocked.Exchange(ref InputHooks.RightMouseHeld, isDown ? 1 : 0);
                SendMouseFlags(isDown ? Win32Interop.MOUSEEVENTF_RIGHTDOWN : Win32Interop.MOUSEEVENTF_RIGHTUP, 0);
            }
            else
            {
                Interlocked.Exchange(ref InputHooks.LeftMouseHeld, isDown ? 1 : 0);
                SendMouseFlags(isDown ? Win32Interop.MOUSEEVENTF_LEFTDOWN : Win32Interop.MOUSEEVENTF_LEFTUP, 0);
            }
        }

        private static int HandleMouseClick(Dictionary<string, object> req, string action)
        {
            int x = JsonRpcProtocol.GetInt(req, "x", -1);
            int y = JsonRpcProtocol.GetInt(req, "y", -1);
            int hoverMs = Math.Max(10, Math.Min(500, JsonRpcProtocol.GetInt(req, "hoverMs", InputHooks.DefaultHoverMs)));
            int appliedHoverMs = 0;
            if (x >= 0 && y >= 0)
            {
                MoveNorm(x, y);
                Thread.Sleep(hoverMs);
                appliedHoverMs = hoverMs;
            }
            string btn = action == "right_click" ? "right" : (action == "middle_click" ? "middle" : JsonRpcProtocol.GetString(req, "button", "left"));
            int count = action == "double_click" ? 2 : Math.Max(1, Math.Min(3, JsonRpcProtocol.GetInt(req, "count", 1)));
            SendMouseClick(btn, count);
            return appliedHoverMs;
        }

        private static void HandleDrag(Dictionary<string, object> req)
        {
            int x1 = JsonRpcProtocol.GetInt(req, "x1", 500);
            int y1 = JsonRpcProtocol.GetInt(req, "y1", 500);
            int x2 = JsonRpcProtocol.GetInt(req, "x2", 500);
            int y2 = JsonRpcProtocol.GetInt(req, "y2", 500);
            int steps = Math.Max(6, Math.Min(24, JsonRpcProtocol.GetInt(req, "steps", 12)));
            bool wasArmed = InputHooks.IsArmed;
            MoveNorm(x1, y1);
            Thread.Sleep(15);
            Interlocked.Exchange(ref InputHooks.LeftMouseHeld, 1);
            SendMouseFlags(Win32Interop.MOUSEEVENTF_LEFTDOWN, 0);
            Thread.Sleep(20);
            for (int i = 1; i <= steps; i++)
            {
                if (wasArmed && !InputHooks.IsArmed) break;
                int ix = x1 + (int)Math.Round((x2 - x1) * (i / (double)steps));
                int iy = y1 + (int)Math.Round((y2 - y1) * (i / (double)steps));
                MoveNorm(ix, iy);
                Thread.Sleep(8);
            }
            Thread.Sleep(18);
            SendMouseFlags(Win32Interop.MOUSEEVENTF_LEFTUP, 0);
            Interlocked.Exchange(ref InputHooks.LeftMouseHeld, 0);
        }

        private static void HandleScroll(Dictionary<string, object> req)
        {
            int x = JsonRpcProtocol.GetInt(req, "x", -1);
            int y = JsonRpcProtocol.GetInt(req, "y", -1);
            if (x >= 0 && y >= 0) MoveNorm(x, y);
            else
            {
                IntPtr fgW = Win32Interop.GetForegroundWindow();
                Win32Interop.RECT fr;
                Win32Interop.POINT cp;
                Rectangle b = ScreenCapture.LastMonitorBounds;
                if (fgW != IntPtr.Zero && Win32Interop.GetWindowRect(fgW, out fr) && Win32Interop.GetCursorPos(out cp))
                {
                    bool inside = cp.x >= fr.left + 12 && cp.x <= fr.right - 12 && cp.y >= fr.top + 80 && cp.y <= fr.bottom - 12;
                    if (!inside && (fr.right - fr.left) > 120 && (fr.bottom - fr.top) > 120 && !b.IsEmpty)
                    {
                        int cx = (fr.left + fr.right) / 2;
                        int cy = (fr.top + fr.bottom) / 2;
                        MoveNorm(
                            JsonRpcProtocol.ClampNorm((cx - b.Left) * 1000.0 / Math.Max(1, b.Width)),
                            JsonRpcProtocol.ClampNorm((cy - b.Top) * 1000.0 / Math.Max(1, b.Height)));
                    }
                }
            }
            int dy = JsonRpcProtocol.GetInt(req, "dy", 0);
            int dx = JsonRpcProtocol.GetInt(req, "dx", 0);
            if (dy != 0) SendMouseFlags(Win32Interop.MOUSEEVENTF_WHEEL, unchecked((uint)(dy * 120)));
            if (dx != 0) SendMouseFlags(Win32Interop.MOUSEEVENTF_HWHEEL, unchecked((uint)(dx * 120)));
        }

        private static Dictionary<string, object> HandleSwitchWindow(Dictionary<string, object> req, Stopwatch sw)
        {
            IntPtr targetHwnd = IntPtr.Zero;
            string hStr = JsonRpcProtocol.GetString(req, "handle", "");
            long hLong;
            if (!string.IsNullOrEmpty(hStr) && long.TryParse(hStr, out hLong) && hLong != 0)
            {
                targetHwnd = new IntPtr(hLong);
            }
            else
            {
                int wid = JsonRpcProtocol.GetInt(req, "winId", 0);
                if (wid > 0 && ScreenCapture.LastWindowMap.ContainsKey(wid)) targetHwnd = ScreenCapture.LastWindowMap[wid];
            }
            if (targetHwnd == IntPtr.Zero || !Win32Interop.IsWindow(targetHwnd))
            {
                sw.Stop();
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" }, { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) } };
            }
            bool switched = ScreenCapture.ActivateExistingWindow(targetHwnd);
            sw.Stop();
            var titleSb = new StringBuilder(160);
            Win32Interop.GetWindowText(targetHwnd, titleSb, titleSb.Capacity);
            return new Dictionary<string, object>
            {
                { "ok", switched },
                { "action", "switch_window" },
                { "switchedTo", JsonRpcProtocol.Truncate(titleSb.ToString(), 80) },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        private static Dictionary<string, object> HandleKeyAction(Dictionary<string, object> req)
        {
            string combo = JsonRpcProtocol.GetString(req, "combo", "");
            if (string.IsNullOrWhiteSpace(combo)) combo = JsonRpcProtocol.GetString(req, "key", "");
            if (string.IsNullOrWhiteSpace(combo))
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "empty_key_combo" } };
            }
            string expectedFgHandle = JsonRpcProtocol.GetString(req, "expectedFgHandle", "");
            int expectedFgPid = JsonRpcProtocol.GetInt(req, "expectedFgPid", 0);
            if (!string.IsNullOrEmpty(expectedFgHandle) || expectedFgPid > 0)
            {
                IntPtr curFg = Win32Interop.GetForegroundWindow();
                string curHandle = curFg.ToInt64().ToString();
                uint curPid = 0;
                if (curFg != IntPtr.Zero) try { Win32Interop.GetWindowThreadProcessId(curFg, out curPid); } catch { }
                bool handleMismatch = !string.IsNullOrEmpty(expectedFgHandle) && expectedFgHandle != "0" && !string.Equals(curHandle, expectedFgHandle, StringComparison.Ordinal);
                bool pidMismatch = expectedFgPid > 0 && (int)curPid != expectedFgPid;
                if (pidMismatch || (expectedFgPid <= 0 && handleMismatch))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false }, { "error", "fg_window_changed" },
                        { "expectedFgHandle", expectedFgHandle }, { "actualFgHandle", curHandle },
                        { "expectedFgPid", expectedFgPid }, { "actualFgPid", (int)curPid }
                    };
                }
            }
            if (!SendKeyCombo(combo))
            {
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", "unsupported_key_combo: " + combo }
                };
            }
            return null;
        }

        private static Dictionary<string, object> HandleWait(Dictionary<string, object> req, Stopwatch sw)
        {
            int ms = Math.Max(0, Math.Min(4000, JsonRpcProtocol.GetInt(req, "ms", 300)));
            bool smart = JsonRpcProtocol.GetBool(req, "smart", true);
            bool useSteadyGate = JsonRpcProtocol.GetBool(req, "steadyGate", InputHooks.SteadyWaitGate);
            var waitSw = Stopwatch.StartNew();
            IntPtr startFg = Win32Interop.GetForegroundWindow();
            ulong startHash = 0;
            bool hasStartHash = false;
            Rectangle bounds = ScreenCapture.LastMonitorBounds;
            if (smart && !bounds.IsEmpty)
            {
                using (var initSmall = ScreenCapture.CaptureScaledGdi(bounds, 64))
                {
                    startHash = ScreenImaging.ComputeDHash(initSmall);
                    hasStartHash = true;
                }
            }
            long lastHashCheckMs = 0;
            bool wokeEarly = false;
            bool changeDetected = false;
            long changeAtMs = 0;
            int steadyFrames = 0;
            ulong prevAnimHash = startHash;

            while (waitSw.ElapsedMilliseconds < ms)
            {
                long rem = ms - waitSw.ElapsedMilliseconds;
                if (rem <= 0) break;
                Thread.Sleep((int)Math.Min(25, rem));
                if (!smart || waitSw.ElapsedMilliseconds < 50) continue;

                if (!changeDetected)
                {
                    IntPtr curFg = Win32Interop.GetForegroundWindow();
                    if (curFg != IntPtr.Zero && curFg != startFg)
                    {
                        changeDetected = true;
                        changeAtMs = waitSw.ElapsedMilliseconds;
                        lastHashCheckMs = changeAtMs;
                        steadyFrames = 0;
                        if (!bounds.IsEmpty) using (var s0 = ScreenCapture.CaptureScaledGdi(bounds, 64)) prevAnimHash = ScreenImaging.ComputeDHash(s0);
                        continue;
                    }
                    if (waitSw.ElapsedMilliseconds >= 120 && hasStartHash && !bounds.IsEmpty && (waitSw.ElapsedMilliseconds - lastHashCheckMs) >= 100)
                    {
                        lastHashCheckMs = waitSw.ElapsedMilliseconds;
                        using (var small = ScreenCapture.CaptureScaledGdi(bounds, 64))
                        {
                            ulong ch = ScreenImaging.ComputeDHash(small);
                            if (ScreenImaging.HammingDistance(startHash, ch) >= 4)
                            {
                                changeDetected = true;
                                changeAtMs = waitSw.ElapsedMilliseconds;
                                prevAnimHash = ch;
                                steadyFrames = 0;
                            }
                        }
                    }
                }
                else if ((waitSw.ElapsedMilliseconds - lastHashCheckMs) >= 95)
                {
                    lastHashCheckMs = waitSw.ElapsedMilliseconds;
                    if (bounds.IsEmpty || (!useSteadyGate && (waitSw.ElapsedMilliseconds - changeAtMs) >= 240))
                    {
                        wokeEarly = true;
                        break;
                    }
                    using (var small = ScreenCapture.CaptureScaledGdi(bounds, 64))
                    {
                        ulong ch = ScreenImaging.ComputeDHash(small);
                        ulong bh, uh;
                        WinRtBridge.ComputePartitionDHashes(small, out bh, out uh);
                        int stepDiff = ScreenImaging.HammingDistance(prevAnimHash, ch);
                        prevAnimHash = ch;
                        if (stepDiff <= 2)
                        {
                            steadyFrames++;
                            if (!useSteadyGate || steadyFrames >= 2) { wokeEarly = true; break; }
                        }
                        else steadyFrames = 0;
                    }
                }
            }
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true }, { "action", "wait" }, { "wokeEarly", wokeEarly }, { "ms", Math.Round(waitSw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        internal static void MoveNorm(int normX, int normY)
        {
            int nx = JsonRpcProtocol.ClampNorm(normX);
            int ny = JsonRpcProtocol.ClampNorm(normY);
            Rectangle b = ScreenCapture.LastMonitorBounds;
            int px = b.Left + (int)Math.Round((nx / 1000.0) * Math.Max(1, b.Width - 1));
            int py = b.Top + (int)Math.Round((ny / 1000.0) * Math.Max(1, b.Height - 1));

            int vLeft = Win32Interop.GetSystemMetrics(Win32Interop.SM_XVIRTUALSCREEN);
            int vTop = Win32Interop.GetSystemMetrics(Win32Interop.SM_YVIRTUALSCREEN);
            int vW = Math.Max(1, Win32Interop.GetSystemMetrics(Win32Interop.SM_CXVIRTUALSCREEN));
            int vH = Math.Max(1, Win32Interop.GetSystemMetrics(Win32Interop.SM_CYVIRTUALSCREEN));

            var inp = new Win32Interop.INPUT[1];
            inp[0].type = Win32Interop.INPUT_MOUSE;
            inp[0].u.mi.dx = (int)Math.Round(((px - vLeft) * 65535.0) / Math.Max(1, vW - 1));
            inp[0].u.mi.dy = (int)Math.Round(((py - vTop) * 65535.0) / Math.Max(1, vH - 1));
            inp[0].u.mi.dwFlags = Win32Interop.MOUSEEVENTF_MOVE | Win32Interop.MOUSEEVENTF_ABSOLUTE | Win32Interop.MOUSEEVENTF_VIRTUALDESK;
            inp[0].u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            Win32Interop.SendInput(1, inp, Marshal.SizeOf(typeof(Win32Interop.INPUT)));
        }

        internal static void SendMouseClick(string button, int count)
        {
            uint downFlag = Win32Interop.MOUSEEVENTF_LEFTDOWN;
            uint upFlag = Win32Interop.MOUSEEVENTF_LEFTUP;
            if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase))
            {
                downFlag = Win32Interop.MOUSEEVENTF_RIGHTDOWN;
                upFlag = Win32Interop.MOUSEEVENTF_RIGHTUP;
            }
            else if (string.Equals(button, "middle", StringComparison.OrdinalIgnoreCase))
            {
                downFlag = Win32Interop.MOUSEEVENTF_MIDDLEDOWN;
                upFlag = Win32Interop.MOUSEEVENTF_MIDDLEUP;
            }
            for (int i = 0; i < count; i++)
            {
                var inp = new Win32Interop.INPUT[2];
                inp[0].type = Win32Interop.INPUT_MOUSE; inp[0].u.mi.dwFlags = downFlag; inp[0].u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                inp[1].type = Win32Interop.INPUT_MOUSE; inp[1].u.mi.dwFlags = upFlag; inp[1].u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                Win32Interop.SendInput(2, inp, Marshal.SizeOf(typeof(Win32Interop.INPUT)));
                if (i + 1 < count) Thread.Sleep(24);
            }
        }

        internal static void SendMouseFlags(uint flags, uint mouseData)
        {
            var inp = new Win32Interop.INPUT[1];
            inp[0].type = Win32Interop.INPUT_MOUSE;
            inp[0].u.mi.dwFlags = flags;
            inp[0].u.mi.mouseData = mouseData;
            inp[0].u.mi.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            Win32Interop.SendInput(1, inp, Marshal.SizeOf(typeof(Win32Interop.INPUT)));
        }

        internal static bool SendKeyCombo(string combo)
        {
            string normalizedCombo = (combo ?? "").Trim();
            if (string.IsNullOrEmpty(normalizedCombo)) return false;
            if (normalizedCombo == "+")
            {
                normalizedCombo = "plus";
            }
            else if (normalizedCombo.EndsWith("++", StringComparison.Ordinal))
            {
                normalizedCombo = normalizedCombo.Substring(0, normalizedCombo.Length - 1) + "plus";
            }
            string[] parts = normalizedCombo.Split(new[] { '+' }, StringSplitOptions.None);
            var vks = new List<ushort>();
            foreach (var raw in parts)
            {
                string tok = raw.Trim();
                if (string.IsNullOrEmpty(tok)) return false;
                ushort vk;
                if (KeyMap.TryGetValue(tok, out vk)) vks.Add(vk);
                else if (tok.Length == 1)
                {
                    char c = char.ToUpperInvariant(tok[0]);
                    if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) vks.Add((ushort)c);
                    else return false;
                }
                else
                {
                    return false;
                }
            }
            if (vks.Count == 0) return false;

            int sz = Marshal.SizeOf(typeof(Win32Interop.INPUT));
            if (vks.Count == 1)
            {
                var single = new Win32Interop.INPUT[2];
                uint ext = InputHooks.ExtendedKeys.Contains(vks[0]) ? Win32Interop.KEYEVENTF_EXTENDEDKEY : 0u;
                single[0].type = Win32Interop.INPUT_KEYBOARD; single[0].u.ki.wVk = vks[0]; single[0].u.ki.dwFlags = ext; single[0].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                single[1].type = Win32Interop.INPUT_KEYBOARD; single[1].u.ki.wVk = vks[0]; single[1].u.ki.dwFlags = Win32Interop.KEYEVENTF_KEYUP | ext; single[1].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                Win32Interop.SendInput(2, single, sz);
                return true;
            }

            var modsDown = new Win32Interop.INPUT[vks.Count - 1];
            for (int i = 0; i < vks.Count - 1; i++)
            {
                modsDown[i].type = Win32Interop.INPUT_KEYBOARD;
                modsDown[i].u.ki.wVk = vks[i];
                if (InputHooks.ExtendedKeys.Contains(vks[i])) modsDown[i].u.ki.dwFlags |= Win32Interop.KEYEVENTF_EXTENDEDKEY;
                modsDown[i].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            }
            Win32Interop.SendInput((uint)modsDown.Length, modsDown, sz);
            Thread.Sleep(6);

            ushort mainVk = vks[vks.Count - 1];
            uint mainExt = InputHooks.ExtendedKeys.Contains(mainVk) ? Win32Interop.KEYEVENTF_EXTENDEDKEY : 0u;
            var mainTap = new Win32Interop.INPUT[2];
            mainTap[0].type = Win32Interop.INPUT_KEYBOARD; mainTap[0].u.ki.wVk = mainVk; mainTap[0].u.ki.dwFlags = mainExt; mainTap[0].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            mainTap[1].type = Win32Interop.INPUT_KEYBOARD; mainTap[1].u.ki.wVk = mainVk; mainTap[1].u.ki.dwFlags = Win32Interop.KEYEVENTF_KEYUP | mainExt; mainTap[1].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            Win32Interop.SendInput(2, mainTap, sz);
            Thread.Sleep(6);

            var modsUp = new Win32Interop.INPUT[vks.Count - 1];
            for (int i = 0; i < vks.Count - 1; i++)
            {
                ushort mv = vks[vks.Count - 2 - i];
                modsUp[i].type = Win32Interop.INPUT_KEYBOARD;
                modsUp[i].u.ki.wVk = mv;
                modsUp[i].u.ki.dwFlags = Win32Interop.KEYEVENTF_KEYUP | (InputHooks.ExtendedKeys.Contains(mv) ? Win32Interop.KEYEVENTF_EXTENDEDKEY : 0u);
                modsUp[i].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
            }
            Win32Interop.SendInput((uint)modsUp.Length, modsUp, sz);
            return true;
        }
    }
}
