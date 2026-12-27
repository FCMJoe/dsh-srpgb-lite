using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace SrpgbNative
{
    internal static class Program
    {
        internal static volatile int Running = 1;
        internal static DesktopPetHost PetHost;
        internal static ScreenOverlayHost OverlayHost;

        [STAThread]
        public static void Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            ParentWatchdog.Start(args);
            NativeMicController.Init(JsonRpcProtocol.Emit);
            NativeTtsController.Init(JsonRpcProtocol.Emit);

            try { Win32Interop.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { Win32Interop.SetProcessDPIAware(); } catch { } }

            ScreenImaging.Init();
            InputHooks.Start();

            JsonRpcProtocol.Emit(new Dictionary<string, object>
            {
                { "event", "ready" },
                { "pid", Process.GetCurrentProcess().Id },
                { "nativePet", true },
                { "nativeOcr", WinRtBridge.IsOcrAvailable() },
                { "nativeTtsVoices", NativeTtsController.ListVoiceNames() },
                { "micDevices", NativeMicController.GetDeviceCount() },
                { "pttKey", PttKeyMapper.CurrentPttKey },
                { "pttVk", PttKeyMapper.ToLegacyVk(PttKeyMapper.CurrentPttKey) },
                { "capturingPttKey", PttKeyMapper.CapturingPttKey },
                { "monitors", Screen.AllScreens.Length },
                { "virtualScreen", new Dictionary<string, object>
                    {
                        { "left", Win32Interop.GetSystemMetrics(Win32Interop.SM_XVIRTUALSCREEN) },
                        { "top", Win32Interop.GetSystemMetrics(Win32Interop.SM_YVIRTUALSCREEN) },
                        { "width", Win32Interop.GetSystemMetrics(Win32Interop.SM_CXVIRTUALSCREEN) },
                        { "height", Win32Interop.GetSystemMetrics(Win32Interop.SM_CYVIRTUALSCREEN) }
                    }
                }
            });

            string line;
            while (Running == 1 && (line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                bool shouldExit = JsonRpcProtocol.ProcessLine(line);
                if (shouldExit) break;
            }

            ParentWatchdog.EmergencyTeardownAndExit(0);
        }
    }
}
