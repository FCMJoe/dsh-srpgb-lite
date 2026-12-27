using System;
using System.Collections.Generic;
using System.Threading;

namespace SrpgbNative
{
    internal enum ModRequirement : byte
    {
        None = 0,
        Any = 1,
        Left = 2,
        Right = 3
    }

    internal struct ModifierState
    {
        internal bool LCtrl;
        internal bool RCtrl;
        internal bool LAlt;
        internal bool RAlt;
        internal bool LShift;
        internal bool RShift;

        internal bool AnyCtrl { get { return LCtrl || RCtrl; } }
        internal bool AnyAlt { get { return LAlt || RAlt; } }
        internal bool AnyShift { get { return LShift || RShift; } }
        internal bool AnyPressed { get { return LCtrl || RCtrl || LAlt || RAlt || LShift || RShift; } }
        internal int GroupCount { get { return (AnyCtrl ? 1 : 0) + (AnyAlt ? 1 : 0) + (AnyShift ? 1 : 0); } }

        internal void SetVk(int normModVk, bool down)
        {
            switch (normModVk)
            {
                case 0xA2: LCtrl = down; break;
                case 0xA3: RCtrl = down; break;
                case 0xA4: LAlt = down; break;
                case 0xA5: RAlt = down; break;
                case 0xA0: LShift = down; break;
                case 0xA1: RShift = down; break;
            }
        }

        internal int ToBitMask()
        {
            int mask = 0;
            if (LCtrl) mask |= 1 << 0;
            if (RCtrl) mask |= 1 << 1;
            if (LAlt) mask |= 1 << 2;
            if (RAlt) mask |= 1 << 3;
            if (LShift) mask |= 1 << 4;
            if (RShift) mask |= 1 << 5;
            return mask;
        }

        internal static int VkToBit(int normModVk)
        {
            switch (normModVk)
            {
                case 0xA2: return 1 << 0;
                case 0xA3: return 1 << 1;
                case 0xA4: return 1 << 2;
                case 0xA5: return 1 << 3;
                case 0xA0: return 1 << 4;
                case 0xA1: return 1 << 5;
                default: return 0;
            }
        }
    }

    internal sealed class PttKeySpec
    {
        internal readonly string Canonical;
        internal readonly ModRequirement Ctrl;
        internal readonly ModRequirement Alt;
        internal readonly ModRequirement Shift;
        internal readonly int TriggerCode;
        internal readonly int ModifierGroupCount;
        internal readonly bool IsCombo;
        internal readonly bool IsPureModifier;
        internal readonly bool UsesCapsLock;
        internal readonly bool UsesMouseSideButton;
        internal readonly int LegacyVk;

        internal PttKeySpec(string canonical, ModRequirement ctrl, ModRequirement alt, ModRequirement shift, int triggerCode, int legacyVk)
        {
            Canonical = canonical;
            Ctrl = ctrl;
            Alt = alt;
            Shift = shift;
            TriggerCode = triggerCode;
            ModifierGroupCount = (ctrl != ModRequirement.None ? 1 : 0)
                + (alt != ModRequirement.None ? 1 : 0)
                + (shift != ModRequirement.None ? 1 : 0);
            IsPureModifier = (triggerCode == 0 && ModifierGroupCount > 0);
            IsCombo = (ModifierGroupCount >= 2) || (ModifierGroupCount >= 1 && triggerCode != 0);
            UsesCapsLock = (triggerCode == Win32Interop.VK_CAPITAL);
            UsesMouseSideButton = (triggerCode == PttKeyMapper.MouseX1Code || triggerCode == PttKeyMapper.MouseX2Code);
            LegacyVk = legacyVk;
        }

        internal bool MatchesModifiers(ModifierState state)
        {
            return MatchGroup(Ctrl, state.LCtrl, state.RCtrl)
                && MatchGroup(Alt, state.LAlt, state.RAlt)
                && MatchGroup(Shift, state.LShift, state.RShift);
        }

        internal bool ContainsModifierVk(int normModVk)
        {
            switch (normModVk)
            {
                case 0xA2: return Ctrl == ModRequirement.Any || Ctrl == ModRequirement.Left;
                case 0xA3: return Ctrl == ModRequirement.Any || Ctrl == ModRequirement.Right;
                case 0xA4: return Alt == ModRequirement.Any || Alt == ModRequirement.Left;
                case 0xA5: return Alt == ModRequirement.Any || Alt == ModRequirement.Right;
                case 0xA0: return Shift == ModRequirement.Any || Shift == ModRequirement.Left;
                case 0xA1: return Shift == ModRequirement.Any || Shift == ModRequirement.Right;
                default: return false;
            }
        }

        private static bool MatchGroup(ModRequirement req, bool leftDown, bool rightDown)
        {
            switch (req)
            {
                case ModRequirement.None: return !leftDown && !rightDown;
                case ModRequirement.Any: return leftDown || rightDown;
                case ModRequirement.Left: return leftDown;
                case ModRequirement.Right: return rightDown;
                default: return false;
            }
        }
    }

    internal static class PttKeyMapper
    {
        internal const string DefaultPttKey = "CapsLock";
        internal const int MouseX1Code = -1;
        internal const int MouseX2Code = -2;
        internal const int LegacyVkMouseX1 = 0x05;
        internal const int LegacyVkMouseX2 = 0x06;

        private struct ModTokenInfo
        {
            internal int Group; // 0=Ctrl, 1=Alt, 2=Shift
            internal ModRequirement Req;
            internal string ComboCanonical;
            internal string SingleCanonical;
            internal int SingleVk;
        }

        private static readonly object StateLock = new object();
        private static readonly Dictionary<string, int> TriggerNameToCode = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        private static readonly Dictionary<int, string> CodeToCanonical = new Dictionary<int, string>();
        private static readonly Dictionary<string, string> TriggerAliasToCanonical = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private static readonly Dictionary<string, ModTokenInfo> ModAliases = new Dictionary<string, ModTokenInfo>(StringComparer.OrdinalIgnoreCase);

        private static PttKeySpec _currentSpec;
        private static int _capturing = 0;
        private static string _capturePreview = "";

        static PttKeyMapper()
        {
            RegisterTrigger("CapsLock", Win32Interop.VK_CAPITAL, "Capital", "Caps");
            RegisterTrigger("Space", 0x20, "Spacebar");
            RegisterTrigger("Tab", 0x09);
            RegisterTrigger("Oemtilde", 0xC0, "`", "Backquote", "Tilde", "Grave");

            for (int i = 1; i <= 12; i++)
            {
                RegisterTrigger("F" + i, 0x6F + i);
            }
            for (char c = 'A'; c <= 'Z'; c++)
            {
                RegisterTrigger(c.ToString(), (int)c);
            }
            for (char d = '0'; d <= '9'; d++)
            {
                RegisterTrigger(d.ToString(), (int)d, "D" + d);
            }

            RegisterTrigger("MouseX1", MouseX1Code, "XButton1", "X1", "Mouse4");
            RegisterTrigger("MouseX2", MouseX2Code, "XButton2", "X2", "Mouse5");

            RegisterMod(0, ModRequirement.Any, "Ctrl", "LeftCtrl", 0xA2, "Ctrl", "Control");
            RegisterMod(0, ModRequirement.Left, "LeftCtrl", "LeftCtrl", 0xA2, "LeftCtrl", "LCtrl", "LControl");
            RegisterMod(0, ModRequirement.Right, "RightCtrl", "RightCtrl", 0xA3, "RightCtrl", "RCtrl", "RControl");

            RegisterMod(1, ModRequirement.Any, "Alt", "LeftAlt", 0xA4, "Alt", "Menu");
            RegisterMod(1, ModRequirement.Left, "LeftAlt", "LeftAlt", 0xA4, "LeftAlt", "LAlt", "LMenu");
            RegisterMod(1, ModRequirement.Right, "RightAlt", "RightAlt", 0xA5, "RightAlt", "RAlt", "RMenu");

            RegisterMod(2, ModRequirement.Any, "Shift", "LeftShift", 0xA0, "Shift");
            RegisterMod(2, ModRequirement.Left, "LeftShift", "LeftShift", 0xA0, "LeftShift", "LShift");
            RegisterMod(2, ModRequirement.Right, "RightShift", "RightShift", 0xA1, "RightShift", "RShift");

            CodeToCanonical[0xA2] = "LeftCtrl";
            CodeToCanonical[0xA3] = "RightCtrl";
            CodeToCanonical[0xA4] = "LeftAlt";
            CodeToCanonical[0xA5] = "RightAlt";
            CodeToCanonical[0xA0] = "LeftShift";
            CodeToCanonical[0xA1] = "RightShift";

            PttKeySpec defSpec;
            string err;
            TryParseSpec(DefaultPttKey, out defSpec, out err);
            _currentSpec = defSpec;
        }

        private static void RegisterTrigger(string canonical, int code, params string[] aliases)
        {
            TriggerNameToCode[canonical] = code;
            CodeToCanonical[code] = canonical;
            TriggerAliasToCanonical[canonical] = canonical;
            if (aliases != null)
            {
                for (int i = 0; i < aliases.Length; i++)
                {
                    if (!string.IsNullOrEmpty(aliases[i]))
                    {
                        TriggerNameToCode[aliases[i]] = code;
                        TriggerAliasToCanonical[aliases[i]] = canonical;
                    }
                }
            }
        }

        private static void RegisterMod(int group, ModRequirement req, string comboCanonical, string singleCanonical, int singleVk, params string[] aliases)
        {
            var info = new ModTokenInfo
            {
                Group = group,
                Req = req,
                ComboCanonical = comboCanonical,
                SingleCanonical = singleCanonical,
                SingleVk = singleVk
            };
            for (int i = 0; i < aliases.Length; i++)
            {
                ModAliases[aliases[i]] = info;
            }
        }

        internal static PttKeySpec CurrentSpec
        {
            get { lock (StateLock) { return _currentSpec; } }
        }

        internal static string CurrentPttKey
        {
            get { lock (StateLock) { return _currentSpec.Canonical; } }
        }

        internal static int CurrentPttCode
        {
            get
            {
                lock (StateLock)
                {
                    if (_currentSpec.TriggerCode != 0) return _currentSpec.TriggerCode;
                    return _currentSpec.IsCombo ? 0 : _currentSpec.LegacyVk;
                }
            }
        }

        internal static bool CapturingPttKey
        {
            get { return Volatile.Read(ref _capturing) == 1; }
        }

        internal static string CapturePreview
        {
            get { lock (StateLock) { return _capturePreview; } }
        }

        internal static void SetCapturePreview(string preview)
        {
            string next = preview ?? "";
            bool changed = false;
            lock (StateLock)
            {
                if (!string.Equals(_capturePreview, next, StringComparison.Ordinal))
                {
                    _capturePreview = next;
                    changed = true;
                }
            }
            if (changed) NotifyHudRefresh();
        }

        internal static bool IsMouseSideButton(string keyName)
        {
            PttKeySpec spec;
            string err;
            return TryParseSpec(keyName, out spec, out err) && spec.UsesMouseSideButton;
        }

        internal static bool IsCapsLockCode(int code)
        {
            return code == Win32Interop.VK_CAPITAL;
        }

        internal static int NormalizeModifierVk(uint vkCode, uint flags)
        {
            switch (vkCode)
            {
                case 0xA2: return 0xA2;
                case 0xA3: return 0xA3;
                case 0x11: return (flags & 0x01) != 0 ? 0xA3 : 0xA2;
                case 0xA4: return 0xA4;
                case 0xA5: return 0xA5;
                case 0x12: return (flags & 0x01) != 0 ? 0xA5 : 0xA4;
                case 0xA0: return 0xA0;
                case 0xA1: return 0xA1;
                case 0x10: return (flags & 0x01) != 0 ? 0xA1 : 0xA0;
                default: return 0;
            }
        }

        internal static string GetReservedConflictReason(ModRequirement ctrl, ModRequirement alt, ModRequirement shift, string triggerCanonical)
        {
            bool hasCtrl = ctrl != ModRequirement.None;
            bool hasAlt = alt != ModRequirement.None;
            bool hasShift = shift != ModRequirement.None;
            string trig = (triggerCanonical ?? "").ToUpperInvariant();

            if (hasCtrl && hasAlt && !hasShift && trig == "A")
                return "Ctrl+Alt+A 为全局挂起/恢复续打保留热键，不能绑定为按住说话键";
            if (hasCtrl && hasAlt && !hasShift && trig == "P")
                return "Ctrl+Alt+P 为全局隐藏/唤回桌宠保留热键，不能绑定为按住说话键";
            if (hasCtrl && !hasAlt && hasShift && trig == "SPACE")
                return "Ctrl+Shift+Space 为代打紧急中断保留热键，不能绑定为按住说话键";
            if (!hasCtrl && hasAlt && !hasShift && trig == "TAB")
                return "Alt+Tab 为系统切窗热键，不能绑定为按住说话键";
            if (!hasCtrl && hasAlt && !hasShift && trig == "F4")
                return "Alt+F4 为系统关闭窗口热键，不能绑定为按住说话键";
            if (hasCtrl && hasAlt && !hasShift && (trig == "DELETE" || trig == "DEL"))
                return "Ctrl+Alt+Delete 为系统保留热键，不能绑定为按住说话键";
            return null;
        }

        internal static bool TryParseSpec(string rawName, out PttKeySpec spec, out string error)
        {
            spec = null;
            error = null;
            if (string.IsNullOrWhiteSpace(rawName))
            {
                error = "无效的 PTT 按键名：不能为空白字符串";
                return false;
            }

            string trimmed = rawName.Trim();
            string[] rawParts = trimmed.Split('+');
            if (rawParts.Length > 4)
            {
                error = "无效的 PTT 组合键：最多支持 4 个按键组合";
                return false;
            }

            ModRequirement ctrl = ModRequirement.None;
            ModRequirement alt = ModRequirement.None;
            ModRequirement shift = ModRequirement.None;
            string ctrlText = null, altText = null, shiftText = null;
            int ctrlVk = 0, altVk = 0, shiftVk = 0;

            string triggerCanonical = null;
            int triggerCode = 0;
            bool isSingleToken = (rawParts.Length == 1);

            for (int i = 0; i < rawParts.Length; i++)
            {
                string part = rawParts[i].Trim();
                if (string.IsNullOrEmpty(part))
                {
                    error = "无效的 PTT 组合键语法：不能包含空键段";
                    return false;
                }
                if (string.Equals(part, "Esc", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(part, "Escape", StringComparison.OrdinalIgnoreCase))
                {
                    error = "Esc 为系统取消与紧急中断保留键，不能绑定为按住说话键";
                    return false;
                }

                ModTokenInfo modInfo;
                if (ModAliases.TryGetValue(part, out modInfo))
                {
                    if (modInfo.Group == 0)
                    {
                        if (ctrl != ModRequirement.None) { error = "修饰键组重复：不能包含多个 Ctrl"; return false; }
                        ctrl = isSingleToken && modInfo.Req == ModRequirement.Any ? ModRequirement.Left : modInfo.Req;
                        ctrlText = isSingleToken ? modInfo.SingleCanonical : modInfo.ComboCanonical;
                        ctrlVk = modInfo.SingleVk;
                    }
                    else if (modInfo.Group == 1)
                    {
                        if (alt != ModRequirement.None) { error = "修饰键组重复：不能包含多个 Alt"; return false; }
                        alt = isSingleToken && modInfo.Req == ModRequirement.Any ? ModRequirement.Left : modInfo.Req;
                        altText = isSingleToken ? modInfo.SingleCanonical : modInfo.ComboCanonical;
                        altVk = modInfo.SingleVk;
                    }
                    else
                    {
                        if (shift != ModRequirement.None) { error = "修饰键组重复：不能包含多个 Shift"; return false; }
                        shift = isSingleToken && modInfo.Req == ModRequirement.Any ? ModRequirement.Left : modInfo.Req;
                        shiftText = isSingleToken ? modInfo.SingleCanonical : modInfo.ComboCanonical;
                        shiftVk = modInfo.SingleVk;
                    }
                    continue;
                }

                if (string.Equals(part, "Delete", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(part, "Del", StringComparison.OrdinalIgnoreCase))
                {
                    if (triggerCanonical != null)
                    {
                        error = "组合键最多只能包含 1 个非修饰触发键";
                        return false;
                    }
                    triggerCanonical = "Delete";
                    triggerCode = 0x2E;
                    continue;
                }

                string normTrig;
                int code;
                if (TriggerAliasToCanonical.TryGetValue(part, out normTrig) && TriggerNameToCode.TryGetValue(normTrig, out code))
                {
                    if (triggerCanonical != null)
                    {
                        error = "组合键最多只能包含 1 个非修饰触发键";
                        return false;
                    }
                    triggerCanonical = normTrig;
                    triggerCode = code;
                    continue;
                }

                error = "不支持的 PTT 按键名 \"" + part + "\"";
                return false;
            }

            string reservedErr = GetReservedConflictReason(ctrl, alt, shift, triggerCanonical);
            if (!string.IsNullOrEmpty(reservedErr))
            {
                error = reservedErr;
                return false;
            }
            if (string.Equals(triggerCanonical, "Delete", StringComparison.OrdinalIgnoreCase))
            {
                error = "不支持绑定 Delete 作为按住说话键";
                return false;
            }

            var ordered = new List<string>(4);
            if (ctrlText != null) ordered.Add(ctrlText);
            if (altText != null) ordered.Add(altText);
            if (shiftText != null) ordered.Add(shiftText);
            if (triggerCanonical != null) ordered.Add(triggerCanonical);

            if (ordered.Count == 0)
            {
                error = "无效的 PTT 按键名";
                return false;
            }

            string canonical = string.Join("+", ordered.ToArray());
            int legacyVk;
            if (triggerCode == MouseX1Code) legacyVk = LegacyVkMouseX1;
            else if (triggerCode == MouseX2Code) legacyVk = LegacyVkMouseX2;
            else if (triggerCode > 0) legacyVk = triggerCode;
            else legacyVk = ctrlVk != 0 ? ctrlVk : (altVk != 0 ? altVk : shiftVk);

            spec = new PttKeySpec(canonical, ctrl, alt, shift, triggerCode, legacyVk);
            return true;
        }

        internal static bool TryParseKeyName(string rawName, out string canonical, out int code)
        {
            PttKeySpec spec;
            string err;
            if (TryParseSpec(rawName, out spec, out err))
            {
                canonical = spec.Canonical;
                code = spec.TriggerCode != 0 ? spec.TriggerCode : (spec.IsCombo ? 0 : spec.LegacyVk);
                return true;
            }
            canonical = DefaultPttKey;
            code = Win32Interop.VK_CAPITAL;
            return false;
        }

        internal static string BuildCaptureCandidate(ModifierState heldMods, string triggerKey)
        {
            if (string.IsNullOrEmpty(triggerKey)) return "";
            var parts = new List<string>(4);
            if (heldMods.AnyCtrl) parts.Add("Ctrl");
            if (heldMods.AnyAlt) parts.Add("Alt");
            if (heldMods.AnyShift) parts.Add("Shift");
            parts.Add(triggerKey);
            return string.Join("+", parts.ToArray());
        }

        internal static string BuildPureModifierCaptureCandidate(ModifierState mods, int firstSingleModVk)
        {
            int groups = mods.GroupCount;
            if (groups <= 0) return "";
            if (groups == 1)
            {
                string single;
                if (firstSingleModVk != 0 && CodeToCanonical.TryGetValue(firstSingleModVk, out single))
                {
                    if ((firstSingleModVk == 0xA2 && mods.LCtrl) || (firstSingleModVk == 0xA3 && mods.RCtrl)
                        || (firstSingleModVk == 0xA4 && mods.LAlt) || (firstSingleModVk == 0xA5 && mods.RAlt)
                        || (firstSingleModVk == 0xA0 && mods.LShift) || (firstSingleModVk == 0xA1 && mods.RShift))
                    {
                        return single;
                    }
                }
                if (mods.RCtrl) return "RightCtrl";
                if (mods.LCtrl) return "LeftCtrl";
                if (mods.RAlt) return "RightAlt";
                if (mods.LAlt) return "LeftAlt";
                if (mods.RShift) return "RightShift";
                if (mods.LShift) return "LeftShift";
                return "";
            }

            var parts = new List<string>(3);
            if (mods.AnyCtrl) parts.Add("Ctrl");
            if (mods.AnyAlt) parts.Add("Alt");
            if (mods.AnyShift) parts.Add("Shift");
            return string.Join("+", parts.ToArray());
        }

        internal static bool TryFromVk(uint vkCode, out string canonical, out int code)
        {
            canonical = "";
            code = 0;
            if (vkCode == 0x12) { canonical = "LeftAlt"; code = 0xA4; return true; }
            if (vkCode == 0x11) { canonical = "LeftCtrl"; code = 0xA2; return true; }
            if (vkCode == 0x10) { canonical = "LeftShift"; code = 0xA0; return true; }
            string hit;
            if (CodeToCanonical.TryGetValue((int)vkCode, out hit))
            {
                canonical = hit;
                code = (int)vkCode;
                return true;
            }
            return false;
        }

        internal static bool TryFromLegacyVk(int vk, out string canonical, out int code)
        {
            if (vk == LegacyVkMouseX1)
            {
                canonical = "MouseX1";
                code = MouseX1Code;
                return true;
            }
            if (vk == LegacyVkMouseX2)
            {
                canonical = "MouseX2";
                code = MouseX2Code;
                return true;
            }
            if (vk > 0)
            {
                return TryFromVk((uint)vk, out canonical, out code);
            }
            canonical = "";
            code = 0;
            return false;
        }

        internal static int ToLegacyVk(string keyName)
        {
            PttKeySpec spec;
            string err;
            if (!TryParseSpec(keyName, out spec, out err)) return Win32Interop.VK_CAPITAL;
            return spec.LegacyVk;
        }

        internal static bool TrySetPttKey(string rawName, out string canonical)
        {
            string err;
            return TrySetPttKey(rawName, out canonical, out err);
        }

        internal static bool TrySetPttKey(string rawName, out string canonical, out string error)
        {
            PttKeySpec spec;
            if (!TryParseSpec(rawName, out spec, out error))
            {
                canonical = CurrentPttKey;
                return false;
            }
            lock (StateLock)
            {
                _currentSpec = spec;
            }
            canonical = spec.Canonical;
            NotifyHudRefresh();
            return true;
        }

        internal static bool TrySetPttFromLegacyVk(int vk, out string canonical)
        {
            int code;
            string singleName;
            if (!TryFromLegacyVk(vk, out singleName, out code))
            {
                canonical = CurrentPttKey;
                return false;
            }
            return TrySetPttKey(singleName, out canonical);
        }

        internal static void SetCapturing(bool active)
        {
            lock (StateLock)
            {
                _capturePreview = "";
            }
            int next = active ? 1 : 0;
            int prev = Interlocked.Exchange(ref _capturing, next);
            if (prev != next)
            {
                NotifyHudRefresh();
                try
                {
                    JsonRpcProtocol.Emit(new Dictionary<string, object>
                    {
                        { "event", "ptt_capture_changed" },
                        { "capturingPttKey", active },
                        { "pttKey", CurrentPttKey },
                        { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                    });
                }
                catch { }
            }
        }

        internal static void NotifyHudRefresh()
        {
            try
            {
                if (Program.PetHost != null)
                {
                    Program.PetHost.RefreshPttState(CurrentPttKey, CapturingPttKey);
                }
            }
            catch { }
        }
    }
}
