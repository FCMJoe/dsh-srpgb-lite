using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Web.Script.Serialization;

namespace SrpgbNative
{
    internal static class JsonRpcProtocol
    {
        private static readonly object StdoutLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };

        internal static void Emit(Dictionary<string, object> obj)
        {
            string s = Json.Serialize(obj);
            lock (StdoutLock)
            {
                Console.Out.WriteLine(s);
                Console.Out.Flush();
            }
        }

        internal static bool ProcessLine(string line)
        {
            int reqId = 0;
            try
            {
                var req = Json.Deserialize<Dictionary<string, object>>(line);
                reqId = GetInt(req, "id", 0);
                string cmd = GetString(req, "cmd", "");
                var result = HandleCommand(cmd, req);
                result["id"] = reqId;
                Emit(result);
                return cmd == "shutdown";
            }
            catch (Exception ex)
            {
                Emit(new Dictionary<string, object>
                {
                    { "id", reqId },
                    { "ok", false },
                    { "error", ex.Message }
                });
                return false;
            }
        }

        private static Dictionary<string, object> HandleCommand(string cmd, Dictionary<string, object> req)
        {
            switch (cmd)
            {
                case "ping":
                case "status":
                    Rectangle petRect = InputHooks.GetPetScreenBounds();
                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                        { "frameGen", ScreenCapture.CurrentFrameGen },
                        { "armed", InputHooks.IsArmed },
                        { "sessionActive", InputHooks.IsSessionActive },
                        { "mousePreempt", InputHooks.IsMousePreempt },
                        { "hoverMs", InputHooks.DefaultHoverMs },
                        { "micMode", NativeMicController.CurrentMode },
                        { "micHandleOpen", NativeMicController.IsHandleOpen },
                        { "pttHeld", NativeMicController.IsPttHeld },
                        { "pttKey", PttKeyMapper.CurrentPttKey },
                        { "pttVk", PttKeyMapper.ToLegacyVk(PttKeyMapper.CurrentPttKey) },
                        { "capturingPttKey", PttKeyMapper.CapturingPttKey },
                        { "petVisible", !petRect.IsEmpty },
                        { "petCollapsed", DesktopPetHost.IsCollapsed(Program.PetHost) },
                        { "petCaptureExcludedByOs", DesktopPetHost.IsCaptureExcluded(Program.PetHost) },
                        { "petBounds", new Dictionary<string, object>
                            {
                                { "left", petRect.Left }, { "top", petRect.Top },
                                { "width", petRect.Width }, { "height", petRect.Height }
                            }
                        }
                    };

                case "arm_guard":
                    return InputHooks.HandleArmGuard(req);

                case "disarm_guard":
                    return InputHooks.HandleDisarmGuard(req);

                case "session_state":
                    return InputHooks.HandleSessionState(req);

                case "release_inputs":
                    InputHooks.ReleaseAllInputs();
                    return new Dictionary<string, object> { { "ok", true } };

                case "capture":
                    return ScreenCapture.HandleCapture(req);

                case "ocr":
                    return WinRtBridge.HandleOcrCommand(req, () =>
                    {
                        IntPtr fg; string t, p;
                        var sc = ScreenCapture.ResolveTargetScreen(out fg, out t, out p);
                        Bitmap r, z;
                        ScreenCapture.CaptureFrameAndOptionalZoom(sc.Bounds, Math.Max(640, GetInt(req, "maxWidth", 1280)), false, 500, 500, out r, out z);
                        if (z != null) z.Dispose();
                        return r;
                    });

                case "mic_config":
                    return HandleMicOrVoiceState(req, true);

                case "set_voice_state":
                    return HandleMicOrVoiceState(req, false);

                case "set_ptt_key":
                    return HandleSetPttKey(req);

                case "mic_status":
                    return NativeMicController.GetStatus();

                case "tts_voices":
                    return new Dictionary<string, object> { { "ok", true }, { "voices", NativeTtsController.ListVoicesDetailed() } };

                case "tts_speak":
                    return NativeTtsController.SpeakText(
                        GetString(req, "text", ""),
                        GetString(req, "voice", "Huihui"),
                        GetBool(req, "dryRun", false));

                case "tts_play_wav":
                    return NativeTtsController.PlayWavBase64(
                        GetString(req, "wavBase64", ""),
                        GetString(req, "voice", "cloud"),
                        GetBool(req, "dryRun", false));

                case "tts_stop":
                    NativeTtsController.Stop(true);
                    return new Dictionary<string, object> { { "ok", true } };

                case "crop":
                    return ScreenCapture.HandleCrop(req);

                case "hash":
                    return ScreenCapture.HandleFastHash(req);

                case "act":
                    return InputActions.HandleAction(req);

                case "pet_update":
                case "set_pet_state":
                    return HandlePetUpdate(req);

                case "pet_hide":
                    return HandlePetHide();

                case "overlay_draw":
                    return OverlayCommands.HandleOverlayDraw(req);

                case "overlay_annotate":
                    return OverlayCommands.HandleOverlayAnnotate(req);

                case "overlay_clear":
                    return OverlayCommands.HandleOverlayClear(req);

                case "overlay_status":
                    return OverlayCommands.HandleOverlayStatus();

                case "overlay_probe":
                    return OverlayCommands.HandleOverlayProbe(req);

                case "shutdown":
                    InputHooks.DisarmAll();
                    try { if (Program.OverlayHost != null) Program.OverlayHost.Clear("all"); } catch { }
                    try { if (Program.PetHost != null) Program.PetHost.HidePet(); } catch { }
                    return new Dictionary<string, object> { { "ok", true } };

                default:
                    return new Dictionary<string, object> { { "ok", false }, { "error", "unknown command: " + cmd } };
            }
        }

        private static Dictionary<string, object> HandleSetPttKey(Dictionary<string, object> req)
        {
            if (req != null && (req.ContainsKey("capturing") || req.ContainsKey("capturingPttKey")))
            {
                bool cap = req.ContainsKey("capturingPttKey")
                    ? GetBool(req, "capturingPttKey", false)
                    : GetBool(req, "capturing", false);
                InputHooks.SetPttCaptureMode(cap);
            }

            if (req != null && req.ContainsKey("pttKey"))
            {
                string rawKey = GetString(req, "pttKey", "");
                string canonical;
                if (!PttKeyMapper.TrySetPttKey(rawKey, out canonical))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", "unsupported_ptt_key: " + rawKey },
                        { "pttKey", PttKeyMapper.CurrentPttKey },
                        { "capturingPttKey", PttKeyMapper.CapturingPttKey }
                    };
                }
                InputHooks.SetPttCaptureMode(false);
                InputHooks.ResetPttHeld(false);
            }
            else if (req != null && req.ContainsKey("pttVk"))
            {
                int vk = GetInt(req, "pttVk", 0);
                string canonical;
                if (!PttKeyMapper.TrySetPttFromLegacyVk(vk, out canonical))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", "unsupported_ptt_vk: " + vk },
                        { "pttKey", PttKeyMapper.CurrentPttKey },
                        { "capturingPttKey", PttKeyMapper.CapturingPttKey }
                    };
                }
                InputHooks.SetPttCaptureMode(false);
                InputHooks.ResetPttHeld(false);
            }

            string activeKey = PttKeyMapper.CurrentPttKey;
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "pttKey", activeKey },
                { "pttVk", PttKeyMapper.ToLegacyVk(activeKey) },
                { "isMouseSideButton", PttKeyMapper.IsMouseSideButton(activeKey) },
                { "capturingPttKey", PttKeyMapper.CapturingPttKey }
            };
        }

        private static Dictionary<string, object> HandleMicOrVoiceState(Dictionary<string, object> req, bool defaultOffIfMissing)
        {
            string pttKeyWarning = null;
            if (req != null && req.ContainsKey("pttKey"))
            {
                string rawKey = GetString(req, "pttKey", "");
                string canonical;
                if (!string.IsNullOrWhiteSpace(rawKey))
                {
                    if (!PttKeyMapper.TrySetPttKey(rawKey, out canonical))
                    {
                        pttKeyWarning = "unsupported_ptt_key: " + rawKey;
                    }
                    else
                    {
                        InputHooks.ResetPttHeld(false);
                    }
                }
            }
            else if (req != null && req.ContainsKey("pttVk"))
            {
                int vk = GetInt(req, "pttVk", 0);
                string canonical;
                if (vk > 0 && PttKeyMapper.TrySetPttFromLegacyVk(vk, out canonical))
                {
                    InputHooks.ResetPttHeld(false);
                }
            }

            bool hasCaptureField = req != null && (req.ContainsKey("capturingPttKey") || req.ContainsKey("capturing"));
            if (hasCaptureField)
            {
                bool cap = req.ContainsKey("capturingPttKey")
                    ? GetBool(req, "capturingPttKey", false)
                    : GetBool(req, "capturing", false);
                InputHooks.SetPttCaptureMode(cap);
            }

            string mode = null;
            if (req != null && req.ContainsKey("mode")) mode = GetString(req, "mode", "off");
            else if (req != null && req.ContainsKey("micMode")) mode = GetString(req, "micMode", "off");
            else if (defaultOffIfMissing) mode = "off";

            if (pttKeyWarning != null && mode == null && !hasCaptureField)
            {
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", pttKeyWarning },
                    { "pttKeyWarning", pttKeyWarning },
                    { "pttKey", PttKeyMapper.CurrentPttKey },
                    { "capturingPttKey", PttKeyMapper.CapturingPttKey }
                };
            }

            Dictionary<string, object> status;
            if (mode != null)
            {
                if (!string.Equals(mode.Trim(), "ptt", StringComparison.OrdinalIgnoreCase))
                {
                    InputHooks.ResetPttHeld(true);
                }
                status = NativeMicController.Configure(mode);
            }
            else
            {
                status = NativeMicController.GetStatus();
            }
            status["micMode"] = NativeMicController.CurrentMode;
            status["pttKey"] = PttKeyMapper.CurrentPttKey;
            status["capturingPttKey"] = PttKeyMapper.CapturingPttKey;
            if (pttKeyWarning != null)
            {
                status["pttKeyWarning"] = pttKeyWarning;
            }
            return status;
        }

        private static Dictionary<string, object> HandlePetUpdate(Dictionary<string, object> req)
        {
            bool visible = GetBool(req, "visible", true);
            if (!visible) return HandlePetHide();

            if (Program.PetHost == null)
            {
                Program.PetHost = new DesktopPetHost(Emit, InputHooks.UpdatePetBounds);
            }
            var state = new PetRenderState
            {
                Visible = true,
                SpritePath = GetString(req, "spritePath", ""),
                Tone = GetString(req, "tone", "listen"),
                Badge = GetString(req, "badge", "待命"),
                Title = GetString(req, "title", "霜港战棋小鲸"),
                Body = GetString(req, "body", ""),
                Detail = GetString(req, "detail", ""),
                Sub = GetString(req, "sub", ""),
                ShowRms = GetBool(req, "showRms", false),
                RmsPct = Math.Max(0, Math.Min(100, GetInt(req, "rmsPct", 0))),
                ForceExpand = GetBool(req, "forceExpand", false),
                PttKey = PttKeyMapper.CurrentPttKey,
                CapturingPttKey = PttKeyMapper.CapturingPttKey,
                Buttons = ParseButtons(req, "buttons"),
                SecondaryButtons = ParseButtons(req, "secondaryButtons")
            };
            Program.PetHost.UpdateState(state);
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "visible", true },
                { "pttKey", PttKeyMapper.CurrentPttKey },
                { "capturingPttKey", PttKeyMapper.CapturingPttKey }
            };
        }

        private static Dictionary<string, object> HandlePetHide()
        {
            if (Program.PetHost != null) Program.PetHost.HidePet();
            InputHooks.UpdatePetBounds(false, Rectangle.Empty);
            return new Dictionary<string, object> { { "ok", true }, { "visible", false } };
        }

        private static List<PetButtonSpec> ParseButtons(Dictionary<string, object> req, string key)
        {
            var list = new List<PetButtonSpec>();
            object raw;
            if (req == null || !req.TryGetValue(key, out raw) || raw == null) return list;
            var arr = raw as System.Collections.IEnumerable;
            if (arr == null || raw is string) return list;
            foreach (var item in arr)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string id = GetString(d, "id", "");
                string label = GetString(d, "label", "");
                string style = GetString(d, "style", "default");
                if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(label))
                {
                    list.Add(new PetButtonSpec { Id = id, Label = label, Style = style });
                }
            }
            return list;
        }

        internal static string Truncate(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            s = s.Replace("\r", " ").Replace("\n", " ").Trim();
            return s.Length <= max ? s : s.Substring(0, max);
        }

        internal static int ClampNorm(double v)
        {
            int iv = (int)Math.Round(v);
            if (iv < 0) return 0;
            if (iv > 1000) return 1000;
            return iv;
        }

        internal static string GetString(Dictionary<string, object> dict, string key, string def)
        {
            object v;
            return dict != null && dict.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : def;
        }

        internal static int GetInt(Dictionary<string, object> dict, string key, int def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                int res;
                if (int.TryParse(Convert.ToString(v), out res)) return res;
            }
            return def;
        }

        internal static long GetLong(Dictionary<string, object> dict, string key, long def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                long res;
                if (long.TryParse(Convert.ToString(v), out res)) return res;
            }
            return def;
        }

        internal static bool GetBool(Dictionary<string, object> dict, string key, bool def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                bool b;
                if (bool.TryParse(Convert.ToString(v), out b)) return b;
            }
            return def;
        }

        internal static double GetDouble(Dictionary<string, object> dict, string key, double def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                double res;
                if (double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out res))
                {
                    return res;
                }
            }
            return def;
        }
    }
}
