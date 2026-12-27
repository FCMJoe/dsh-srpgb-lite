using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace SrpgbNative
{
    internal static class TextInputHelper
    {
        private static readonly uint CfPng = Win32Interop.RegisterClipboardFormat("PNG");
        private static readonly uint CfRtf = Win32Interop.RegisterClipboardFormat("Rich Text Format");
        private static readonly uint CfExcludeMonitor = Win32Interop.RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
        private static readonly uint CfCanHistory = Win32Interop.RegisterClipboardFormat("CanIncludeInClipboardHistory");
        private static readonly uint CfCanCloud = Win32Interop.RegisterClipboardFormat("CanUploadToCloudClipboard");

        internal static volatile bool LastCaptureFocusIsPassword = false;
        internal static IntPtr LastCaptureFocusHwnd = IntPtr.Zero;

        private sealed class ClipboardSnapshot : IDisposable
        {
            public List<KeyValuePair<uint, byte[]>> Formats = new List<KeyValuePair<uint, byte[]>>();
            public Bitmap FallbackBitmap = null;
            public bool HasContent = false;
            public bool HasTextOrFiles = false;

            public void Dispose()
            {
                if (FallbackBitmap != null)
                {
                    try { FallbackBitmap.Dispose(); } catch { }
                    FallbackBitmap = null;
                }
            }
        }

        internal static void SendEnterWithoutIme()
        {
            IntPtr imeWnd;
            int prevImeOpen, prevConv;
            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
            try
            {
                InputActions.SendKeyCombo("enter");
                if (imeChanged) Thread.Sleep(25);
            }
            finally
            {
                if (imeChanged) RestoreForegroundIme(imeWnd, prevImeOpen, prevConv);
            }
        }

        internal static void SendTextRobust(string text, bool pressEnter, int pasteSettleMs)
        {
            IntPtr imeWnd;
            int prevImeOpen, prevConv;
            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
            try
            {
                if (!TryPasteTextViaClipboard(text, pasteSettleMs))
                {
                    SendUnicodeTextRaw(text);
                    if (imeChanged) Thread.Sleep(25);
                }
                if (pressEnter)
                {
                    if (imeWnd != IntPtr.Zero)
                    {
                        IntPtr tmp;
                        Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETOPENSTATUS), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out tmp);
                    }
                    Thread.Sleep(25);
                    InputActions.SendKeyCombo("enter");
                    if (imeChanged) Thread.Sleep(35);
                }
            }
            finally
            {
                if (imeChanged) RestoreForegroundIme(imeWnd, prevImeOpen, prevConv);
            }
        }

        internal static void SendUnicodeText(string text)
        {
            IntPtr imeWnd;
            int prevImeOpen, prevConv;
            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
            try
            {
                SendUnicodeTextRaw(text);
                if (imeChanged) Thread.Sleep(25);
            }
            finally
            {
                if (imeChanged) RestoreForegroundIme(imeWnd, prevImeOpen, prevConv);
            }
        }

        private static IntPtr GetFocusedChildHwnd(out IntPtr fgHwnd)
        {
            fgHwnd = Win32Interop.GetForegroundWindow();
            if (fgHwnd == IntPtr.Zero) return IntPtr.Zero;
            uint pid;
            uint tid = Win32Interop.GetWindowThreadProcessId(fgHwnd, out pid);
            if (tid != 0)
            {
                var gui = new Win32Interop.GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(Win32Interop.GUITHREADINFO)) };
                if (Win32Interop.GetGUIThreadInfo(tid, ref gui) && gui.hwndFocus != IntPtr.Zero) return gui.hwndFocus;
            }
            return fgHwnd;
        }

        private static bool SuspendForegroundIme(out IntPtr imeWnd, out int prevOpenStatus, out int prevConvMode)
        {
            imeWnd = IntPtr.Zero;
            prevOpenStatus = 0;
            prevConvMode = 0;
            IntPtr fgHwnd;
            IntPtr focusHwnd = GetFocusedChildHwnd(out fgHwnd);
            if (focusHwnd != IntPtr.Zero) imeWnd = Win32Interop.ImmGetDefaultIMEWnd(focusHwnd);
            if (imeWnd == IntPtr.Zero && fgHwnd != IntPtr.Zero && fgHwnd != focusHwnd) imeWnd = Win32Interop.ImmGetDefaultIMEWnd(fgHwnd);
            if (imeWnd == IntPtr.Zero) return false;

            IntPtr resOpen, resConv, tmp;
            if (Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_GETOPENSTATUS), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out resOpen) != IntPtr.Zero)
                prevOpenStatus = resOpen.ToInt32();
            if (Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_GETCONVERSIONMODE), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out resConv) != IntPtr.Zero)
                prevConvMode = resConv.ToInt32();

            bool changed = false;
            if (prevConvMode != 0)
            {
                Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETCONVERSIONMODE), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out tmp);
                changed = true;
            }
            if (prevOpenStatus != 0)
            {
                Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETOPENSTATUS), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out tmp);
                changed = true;
            }
            if (fgHwnd != IntPtr.Zero && fgHwnd != focusHwnd)
            {
                IntPtr fgIme = Win32Interop.ImmGetDefaultIMEWnd(fgHwnd);
                if (fgIme != IntPtr.Zero && fgIme != imeWnd)
                    Win32Interop.SendMessageTimeout(fgIme, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETOPENSTATUS), IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 60, out tmp);
            }
            return changed;
        }

        private static void RestoreForegroundIme(IntPtr imeWnd, int prevOpenStatus, int prevConvMode)
        {
            if (imeWnd == IntPtr.Zero) return;
            IntPtr res;
            if (prevOpenStatus != 0)
                Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETOPENSTATUS), new IntPtr(prevOpenStatus), Win32Interop.SMTO_ABORTIFHUNG, 60, out res);
            if (prevConvMode != 0)
                Win32Interop.SendMessageTimeout(imeWnd, Win32Interop.WM_IME_CONTROL, new IntPtr(Win32Interop.IMC_SETCONVERSIONMODE), new IntPtr(prevConvMode), Win32Interop.SMTO_ABORTIFHUNG, 60, out res);
        }

        private static bool IsFocusedControlPasswordOrConsole()
        {
            IntPtr fgHwnd;
            IntPtr focusHwnd = GetFocusedChildHwnd(out fgHwnd);
            if (focusHwnd != IntPtr.Zero)
            {
                if ((Win32Interop.GetWindowLong(focusHwnd, Win32Interop.GWL_STYLE) & Win32Interop.ES_PASSWORD) != 0) return true;
                IntPtr pwdChar;
                if (Win32Interop.SendMessageTimeout(focusHwnd, Win32Interop.EM_GETPASSWORDCHAR, IntPtr.Zero, IntPtr.Zero, Win32Interop.SMTO_ABORTIFHUNG, 40, out pwdChar) != IntPtr.Zero && pwdChar != IntPtr.Zero)
                    return true;
                if (LastCaptureFocusIsPassword && LastCaptureFocusHwnd != IntPtr.Zero && (LastCaptureFocusHwnd == focusHwnd || LastCaptureFocusHwnd == fgHwnd))
                    return true;
            }
            var cls = new StringBuilder(128);
            if (fgHwnd != IntPtr.Zero && Win32Interop.GetClassName(fgHwnd, cls, cls.Capacity) > 0)
            {
                string c = cls.ToString();
                if (c.Equals("ConsoleWindowClass", StringComparison.OrdinalIgnoreCase) ||
                    c.Equals("mintty", StringComparison.OrdinalIgnoreCase) ||
                    c.Equals("PuTTY", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool OpenClipboardWithRetry()
        {
            for (int i = 0; i < 6; i++)
            {
                if (Win32Interop.OpenClipboard(IntPtr.Zero)) return true;
                Thread.Sleep(8);
            }
            return false;
        }

        private static ClipboardSnapshot CaptureClipboardSnapshot()
        {
            var snap = new ClipboardSnapshot();
            uint[] safeFormats = new[] { Win32Interop.CF_UNICODETEXT, Win32Interop.CF_HDROP, Win32Interop.CF_DIBV5, Win32Interop.CF_DIB, CfPng, CfRtf };
            if (!OpenClipboardWithRetry()) return null;
            try
            {
                bool hasImage = Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_BITMAP) ||
                                Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_DIB) ||
                                Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_DIBV5);
                snap.HasTextOrFiles = Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_UNICODETEXT) ||
                                      Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_HDROP);
                if (hasImage && !snap.HasTextOrFiles && Win32Interop.IsClipboardFormatAvailable(Win32Interop.CF_BITMAP))
                {
                    IntPtr hBmp = Win32Interop.GetClipboardData(Win32Interop.CF_BITMAP);
                    if (hBmp != IntPtr.Zero)
                    {
                        try { using (var img = Image.FromHbitmap(hBmp)) { snap.FallbackBitmap = new Bitmap(img); snap.HasContent = true; } }
                        catch { }
                    }
                }
                foreach (uint fmt in safeFormats)
                {
                    if (fmt == 0 || !Win32Interop.IsClipboardFormatAvailable(fmt)) continue;
                    if (snap.FallbackBitmap != null && !snap.HasTextOrFiles && (fmt == Win32Interop.CF_DIB || fmt == Win32Interop.CF_DIBV5)) continue;
                    snap.HasContent = true;
                    IntPtr hData = Win32Interop.GetClipboardData(fmt);
                    if (hData == IntPtr.Zero) continue;
                    ulong size = Win32Interop.GlobalSize(hData).ToUInt64();
                    if (size == 0 || size > 32UL * 1024UL * 1024UL) continue;
                    IntPtr ptr = Win32Interop.GlobalLock(hData);
                    if (ptr == IntPtr.Zero) continue;
                    try
                    {
                        var bytes = new byte[(int)size];
                        Marshal.Copy(ptr, bytes, 0, bytes.Length);
                        snap.Formats.Add(new KeyValuePair<uint, byte[]>(fmt, bytes));
                    }
                    finally { Win32Interop.GlobalUnlock(hData); }
                }
            }
            finally { Win32Interop.CloseClipboard(); }
            return snap;
        }

        private static void SetClipboardBytes(uint fmt, byte[] bytes)
        {
            if (bytes == null || bytes.Length == 0) return;
            IntPtr hMem = Win32Interop.GlobalAlloc(Win32Interop.GMEM_MOVEABLE, (UIntPtr)bytes.Length);
            if (hMem == IntPtr.Zero) return;
            IntPtr ptr = Win32Interop.GlobalLock(hMem);
            if (ptr == IntPtr.Zero) { Win32Interop.GlobalFree(hMem); return; }
            try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
            finally { Win32Interop.GlobalUnlock(hMem); }
            if (Win32Interop.SetClipboardData(fmt, hMem) == IntPtr.Zero) Win32Interop.GlobalFree(hMem);
        }

        private static byte[] BitmapToDibBytes(Bitmap src)
        {
            if (src == null || src.Width <= 0 || src.Height <= 0) return null;
            int w = src.Width, h = src.Height, stride = w * 4, headerSize = 40, imgSize = stride * h;
            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb))
            {
                using (var g = Graphics.FromImage(bmp)) g.DrawImageUnscaled(src, 0, 0);
                var dib = new byte[headerSize + imgSize];
                Buffer.BlockCopy(BitConverter.GetBytes(headerSize), 0, dib, 0, 4);
                Buffer.BlockCopy(BitConverter.GetBytes(w), 0, dib, 4, 4);
                Buffer.BlockCopy(BitConverter.GetBytes(h), 0, dib, 8, 4);
                Buffer.BlockCopy(BitConverter.GetBytes((short)1), 0, dib, 12, 2);
                Buffer.BlockCopy(BitConverter.GetBytes((short)32), 0, dib, 14, 2);
                Buffer.BlockCopy(BitConverter.GetBytes(imgSize), 0, dib, 20, 4);
                var bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    for (int y = 0; y < h; y++)
                    {
                        IntPtr srcRow = new IntPtr(bd.Scan0.ToInt64() + (long)y * bd.Stride);
                        Marshal.Copy(srcRow, dib, headerSize + (h - 1 - y) * stride, stride);
                    }
                }
                finally { bmp.UnlockBits(bd); }
                return dib;
            }
        }

        private static void RestoreClipboardSnapshot(ClipboardSnapshot snap)
        {
            if (snap == null) return;
            if (snap.FallbackBitmap != null && !snap.HasTextOrFiles)
            {
                byte[] dib = BitmapToDibBytes(snap.FallbackBitmap);
                if (dib != null && OpenClipboardWithRetry())
                {
                    try { Win32Interop.EmptyClipboard(); SetClipboardBytes(Win32Interop.CF_DIB, dib); }
                    finally { Win32Interop.CloseClipboard(); }
                }
                return;
            }
            if (!OpenClipboardWithRetry()) return;
            try
            {
                Win32Interop.EmptyClipboard();
                foreach (var kv in snap.Formats) SetClipboardBytes(kv.Key, kv.Value);
            }
            finally { Win32Interop.CloseClipboard(); }
        }

        private static bool TryPasteTextViaClipboard(string text, int pasteSettleMs)
        {
            if (IsFocusedControlPasswordOrConsole()) return false;
            using (var snap = CaptureClipboardSnapshot())
            {
                if (snap == null) return false;
                string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");
                byte[] utf16 = Encoding.Unicode.GetBytes(normalized + "\0");
                byte[] zeroDword = new byte[4];
                if (!OpenClipboardWithRetry()) return false;
                uint seqAfterSet = 0;
                try
                {
                    Win32Interop.EmptyClipboard();
                    SetClipboardBytes(Win32Interop.CF_UNICODETEXT, utf16);
                    if (CfExcludeMonitor != 0) SetClipboardBytes(CfExcludeMonitor, zeroDword);
                    if (CfCanHistory != 0) SetClipboardBytes(CfCanHistory, zeroDword);
                    if (CfCanCloud != 0) SetClipboardBytes(CfCanCloud, zeroDword);
                }
                finally
                {
                    Win32Interop.CloseClipboard();
                    seqAfterSet = Win32Interop.GetClipboardSequenceNumber();
                }
                try
                {
                    InputActions.SendKeyCombo("ctrl+v");
                    Thread.Sleep(Math.Max(20, pasteSettleMs));
                }
                finally
                {
                    if (Win32Interop.GetClipboardSequenceNumber() == seqAfterSet) RestoreClipboardSnapshot(snap);
                }
                return true;
            }
        }

        private static void SendUnicodeTextRaw(string text)
        {
            bool pace = text.Length > 4;
            int sz = Marshal.SizeOf(typeof(Win32Interop.INPUT));
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    var enterInp = new Win32Interop.INPUT[2];
                    enterInp[0].type = Win32Interop.INPUT_KEYBOARD; enterInp[0].u.ki.wVk = 0x0D; enterInp[0].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    enterInp[1].type = Win32Interop.INPUT_KEYBOARD; enterInp[1].u.ki.wVk = 0x0D; enterInp[1].u.ki.dwFlags = Win32Interop.KEYEVENTF_KEYUP; enterInp[1].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    Win32Interop.SendInput(2, enterInp, sz);
                    if (pace) Thread.Sleep(1);
                    continue;
                }
                if (char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    char low = text[++i];
                    var pairInp = new Win32Interop.INPUT[4];
                    pairInp[0].type = Win32Interop.INPUT_KEYBOARD; pairInp[0].u.ki.wScan = ch; pairInp[0].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE; pairInp[0].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    pairInp[1].type = Win32Interop.INPUT_KEYBOARD; pairInp[1].u.ki.wScan = low; pairInp[1].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE; pairInp[1].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    pairInp[2].type = Win32Interop.INPUT_KEYBOARD; pairInp[2].u.ki.wScan = ch; pairInp[2].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE | Win32Interop.KEYEVENTF_KEYUP; pairInp[2].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    pairInp[3].type = Win32Interop.INPUT_KEYBOARD; pairInp[3].u.ki.wScan = low; pairInp[3].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE | Win32Interop.KEYEVENTF_KEYUP; pairInp[3].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                    Win32Interop.SendInput(4, pairInp, sz);
                    if (pace) Thread.Sleep(1);
                    continue;
                }
                var inp = new Win32Interop.INPUT[2];
                inp[0].type = Win32Interop.INPUT_KEYBOARD; inp[0].u.ki.wScan = ch; inp[0].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE; inp[0].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                inp[1].type = Win32Interop.INPUT_KEYBOARD; inp[1].u.ki.wScan = ch; inp[1].u.ki.dwFlags = Win32Interop.KEYEVENTF_UNICODE | Win32Interop.KEYEVENTF_KEYUP; inp[1].u.ki.dwExtraInfo = Win32Interop.SKYD_EXTRA_TAG;
                Win32Interop.SendInput(2, inp, sz);
                if (pace) Thread.Sleep(1);
            }
        }
    }
}
