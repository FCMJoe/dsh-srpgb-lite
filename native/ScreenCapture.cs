using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace SrpgbNative
{
    internal static class ScreenCapture
    {
        internal struct CaptureCloakToken
        {
            public bool PetCloaked;
            public bool HudCloaked;
        }

        internal static CaptureCloakToken BeginCaptureCloak()
        {
            var token = new CaptureCloakToken
            {
                PetCloaked = Program.PetHost != null && Program.PetHost.CloakWindowForCapture(),
                HudCloaked = Program.OverlayHost != null && Program.OverlayHost.CloakHudForCapture()
            };
            if (token.PetCloaked || token.HudCloaked)
            {
                Win32Interop.FlushDwmFrame();
            }
            return token;
        }

        internal static void EndCaptureCloak(CaptureCloakToken token)
        {
            if (token.HudCloaked && Program.OverlayHost != null) Program.OverlayHost.UncloakHudAfterCapture();
            if (token.PetCloaked && Program.PetHost != null) Program.PetHost.EndCaptureExclusion();
        }

        internal static int CurrentFrameGen = 0;
        private static string _lastMonitorKey = "";
        internal static Rectangle LastMonitorBounds = Rectangle.Empty;
        internal static Dictionary<int, IntPtr> LastWindowMap = new Dictionary<int, IntPtr>();

        internal static Screen ResolveTargetScreen(out IntPtr fgHwnd, out string fgTitle, out string fgProc)
        {
            fgHwnd = Win32Interop.GetForegroundWindow();
            fgTitle = "";
            fgProc = "";
            if (fgHwnd != IntPtr.Zero)
            {
                var sb = new StringBuilder(256);
                Win32Interop.GetWindowText(fgHwnd, sb, sb.Capacity);
                fgTitle = sb.ToString();
                uint pid;
                Win32Interop.GetWindowThreadProcessId(fgHwnd, out pid);
                fgProc = Win32Interop.GetProcessExeNameFast(pid, null);
            }

            Screen screen = Screen.PrimaryScreen;
            if (fgHwnd != IntPtr.Zero)
            {
                Win32Interop.RECT r;
                if (Win32Interop.GetWindowRect(fgHwnd, out r) && (r.right - r.left) > 40 && (r.bottom - r.top) > 40)
                {
                    screen = Screen.FromPoint(new Point((r.left + r.right) / 2, (r.top + r.bottom) / 2));
                }
            }

            Rectangle b = screen.Bounds;
            string key = b.Left + "," + b.Top + "," + b.Width + "," + b.Height;
            if (key != _lastMonitorKey)
            {
                _lastMonitorKey = key;
                LastMonitorBounds = b;
                CurrentFrameGen++;
            }
            return screen;
        }

        internal static void CaptureFrameAndOptionalZoom(
            Rectangle bounds,
            int maxWidth,
            bool includeZoom,
            int zoomNormX,
            int zoomNormY,
            out Bitmap scaledBmp,
            out Bitmap zoomPatch)
        {
            int dstW = (maxWidth > 0 && bounds.Width > maxWidth) ? maxWidth : bounds.Width;
            int dstH = (dstW == bounds.Width)
                ? bounds.Height
                : Math.Max(1, (int)Math.Round(bounds.Height * ((double)dstW / bounds.Width)));

            zoomPatch = null;
            IntPtr desktopDc = Win32Interop.GetDC(IntPtr.Zero);
            IntPtr memDc = Win32Interop.CreateCompatibleDC(desktopDc);
            IntPtr hBitmap = Win32Interop.CreateCompatibleBitmap(desktopDc, dstW, dstH);
            IntPtr oldObj = Win32Interop.SelectObject(memDc, hBitmap);
            try
            {
                if (dstW == bounds.Width && dstH == bounds.Height)
                {
                    Win32Interop.BitBlt(memDc, 0, 0, dstW, dstH, desktopDc, bounds.Left, bounds.Top, Win32Interop.SRCCOPY);
                }
                else
                {
                    Win32Interop.SetStretchBltMode(memDc, Win32Interop.HALFTONE);
                    Win32Interop.SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                    Win32Interop.StretchBlt(memDc, 0, 0, dstW, dstH, desktopDc, bounds.Left, bounds.Top, bounds.Width, bounds.Height, Win32Interop.SRCCOPY);
                }
                scaledBmp = Image.FromHbitmap(hBitmap);

                if (includeZoom && dstW >= 400 && dstH >= 150)
                {
                    int capW = Math.Min(360, bounds.Width);
                    int capH = Math.Min(110, bounds.Height);
                    int physX = bounds.Left + (int)Math.Round((zoomNormX / 1000.0) * Math.Max(1, bounds.Width - 1));
                    int physY = bounds.Top + (int)Math.Round((zoomNormY / 1000.0) * Math.Max(1, bounds.Height - 1));
                    int srcX = Math.Max(bounds.Left, Math.Min(bounds.Right - capW, physX - capW / 2));
                    int srcY = Math.Max(bounds.Top, Math.Min(bounds.Bottom - capH, physY - capH / 2));

                    IntPtr zBmp = Win32Interop.CreateCompatibleBitmap(desktopDc, capW, capH);
                    IntPtr prev = Win32Interop.SelectObject(memDc, zBmp);
                    try
                    {
                        Win32Interop.BitBlt(memDc, 0, 0, capW, capH, desktopDc, srcX, srcY, Win32Interop.SRCCOPY);
                        zoomPatch = Image.FromHbitmap(zBmp);
                    }
                    finally
                    {
                        Win32Interop.SelectObject(memDc, prev);
                        Win32Interop.DeleteObject(zBmp);
                    }
                }
            }
            finally
            {
                Win32Interop.SelectObject(memDc, oldObj);
                Win32Interop.DeleteObject(hBitmap);
                Win32Interop.DeleteDC(memDc);
                Win32Interop.ReleaseDC(IntPtr.Zero, desktopDc);
            }
        }

        internal static Bitmap CaptureScaledGdi(Rectangle bounds, int maxWidth)
        {
            Bitmap bmp, unused;
            CaptureFrameAndOptionalZoom(bounds, maxWidth, false, 0, 0, out bmp, out unused);
            return bmp;
        }

        private static void MaskPetBoundsOnBitmap(Bitmap bmp, Rectangle screenBounds)
        {
            if (bmp == null || screenBounds.Width <= 0 || screenBounds.Height <= 0) return;
            if (Win32Interop.IsRecordVisible || DesktopPetHost.IsCaptureExcluded(Program.PetHost)) return;
            Rectangle petBounds = InputHooks.GetPetScreenBounds();
            if (petBounds.IsEmpty) return;
            Rectangle inter = Rectangle.Intersect(screenBounds, petBounds);
            if (inter.Width <= 0 || inter.Height <= 0) return;

            double sx = (double)bmp.Width / screenBounds.Width;
            double sy = (double)bmp.Height / screenBounds.Height;
            int mx = Math.Max(0, (int)Math.Floor((inter.Left - screenBounds.Left) * sx) - 1);
            int my = Math.Max(0, (int)Math.Floor((inter.Top - screenBounds.Top) * sy) - 1);
            int mr = Math.Min(bmp.Width, (int)Math.Ceiling((inter.Right - screenBounds.Left) * sx) + 1);
            int mb = Math.Min(bmp.Height, (int)Math.Ceiling((inter.Bottom - screenBounds.Top) * sy) + 1);
            if (mr <= mx || mb <= my) return;
            using (var g = Graphics.FromImage(bmp))
            {
                g.FillRectangle(Brushes.Black, mx, my, mr - mx, mb - my);
            }
        }

        internal static Dictionary<string, object> HandleFastHash(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            IntPtr fgHwnd;
            string fgTitle, fgProc;
            Screen screen = ResolveTargetScreen(out fgHwnd, out fgTitle, out fgProc);
            ulong dhash, boardHash, ui2dHash;
            using (var small = CaptureScaledGdi(screen.Bounds, 64))
            {
                MaskPetBoundsOnBitmap(small, screen.Bounds);
                dhash = ScreenImaging.ComputeDHash(small);
                WinRtBridge.ComputePartitionDHashes(small, out boardHash, out ui2dHash);
            }
            int diff = ScreenImaging.HasLastDHash ? ScreenImaging.HammingDistance(ScreenImaging.LastDHash, dhash) : 64;
            int boardDiff = ScreenImaging.HasLastPartitionHash ? ScreenImaging.HammingDistance(ScreenImaging.LastBoardDHash, boardHash) : 64;
            int ui2dDiff = ScreenImaging.HasLastPartitionHash ? ScreenImaging.HammingDistance(ScreenImaging.LastUi2dDHash, ui2dHash) : 64;
            if (JsonRpcProtocol.GetBool(req, "commit", false))
            {
                ScreenImaging.LastBoardDHash = boardHash;
                ScreenImaging.LastUi2dDHash = ui2dHash;
                ScreenImaging.HasLastPartitionHash = true;
            }
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "hash", dhash.ToString("x16") },
                { "hammingDiff", diff },
                { "boardHash", boardHash.ToString("x16") },
                { "boardDiff", boardDiff },
                { "ui2dHash", ui2dHash.ToString("x16") },
                { "ui2dDiff", ui2dDiff },
                { "frameGen", CurrentFrameGen },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        internal static Dictionary<string, object> HandleCrop(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            if (LastMonitorBounds.IsEmpty)
            {
                IntPtr fg; string t, p;
                ResolveTargetScreen(out fg, out t, out p);
            }
            Rectangle bounds = LastMonitorBounds;
            int normX = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(req, "x", 500));
            int normY = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(req, "y", 500));
            int size = Math.Max(160, Math.Min(1440, JsonRpcProtocol.GetInt(req, "size", 512)));
            int resizeTo = Math.Max(0, Math.Min(1280, JsonRpcProtocol.GetInt(req, "resizeTo", 0)));
            long quality = Math.Max(40, Math.Min(95, JsonRpcProtocol.GetInt(req, "quality", 84)));

            int cw = Math.Min(size, bounds.Width);
            int ch = Math.Min(size, bounds.Height);
            int cx = (int)Math.Round((normX / 1000.0) * Math.Max(1, bounds.Width - 1));
            int cy = (int)Math.Round((normY / 1000.0) * Math.Max(1, bounds.Height - 1));
            int relLeft = Math.Max(0, Math.Min(bounds.Width - cw, cx - cw / 2));
            int relTop = Math.Max(0, Math.Min(bounds.Height - ch, cy - ch / 2));

            int outW = cw, outH = ch;
            if (resizeTo > 0 && Math.Max(cw, ch) != resizeTo)
            {
                double scale = resizeTo / (double)Math.Max(1, Math.Max(cw, ch));
                outW = Math.Max(1, (int)Math.Round(cw * scale));
                outH = Math.Max(1, (int)Math.Round(ch * scale));
            }

            byte[] jpegBytes;
            IntPtr desktopDc = Win32Interop.GetDC(IntPtr.Zero);
            IntPtr memDc = Win32Interop.CreateCompatibleDC(desktopDc);
            IntPtr hBitmap = Win32Interop.CreateCompatibleBitmap(desktopDc, outW, outH);
            IntPtr oldObj = Win32Interop.SelectObject(memDc, hBitmap);
            try
            {
                var cloak = BeginCaptureCloak();
                try
                {
                    if (outW == cw && outH == ch)
                    {
                        Win32Interop.BitBlt(memDc, 0, 0, cw, ch, desktopDc, bounds.Left + relLeft, bounds.Top + relTop, Win32Interop.SRCCOPY);
                    }
                    else
                    {
                        Win32Interop.SetStretchBltMode(memDc, Win32Interop.HALFTONE);
                        Win32Interop.SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                        Win32Interop.StretchBlt(memDc, 0, 0, outW, outH, desktopDc, bounds.Left + relLeft, bounds.Top + relTop, cw, ch, Win32Interop.SRCCOPY);
                    }
                }
                finally
                {
                    EndCaptureCloak(cloak);
                }
                using (var bmp = Image.FromHbitmap(hBitmap)) jpegBytes = ScreenImaging.EncodeJpeg(bmp, quality);
            }
            finally
            {
                Win32Interop.SelectObject(memDc, oldObj);
                Win32Interop.DeleteObject(hBitmap);
                Win32Interop.DeleteDC(memDc);
                Win32Interop.ReleaseDC(IntPtr.Zero, desktopDc);
            }
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true }, { "left", relLeft }, { "top", relTop }, { "width", cw }, { "height", ch },
                { "outWidth", outW }, { "outHeight", outH }, { "monitorW", bounds.Width }, { "monitorH", bounds.Height },
                { "bytes", jpegBytes.Length }, { "jpegBase64", Convert.ToBase64String(jpegBytes) },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        internal static Dictionary<string, object> HandleCapture(Dictionary<string, object> req)
        {
            var swTotal = Stopwatch.StartNew();
            int maxWidth = Math.Max(320, Math.Min(1920, JsonRpcProtocol.GetInt(req, "maxWidth", 1280)));
            long quality = Math.Max(30, Math.Min(95, JsonRpcProtocol.GetInt(req, "quality", 68)));
            bool includeUia = JsonRpcProtocol.GetBool(req, "includeUia", true);
            bool includeOcr = JsonRpcProtocol.GetBool(req, "includeOcr", true);
            bool forceOcr = JsonRpcProtocol.GetBool(req, "forceOcr", false);
            bool includeZoom = JsonRpcProtocol.GetBool(req, "includeZoom", false);
            bool includeGrid = JsonRpcProtocol.GetBool(req, "includeGrid", false);
            bool includeSom = JsonRpcProtocol.GetBool(req, "includeSom", true);
            int uiaMaxNodes = Math.Max(5, Math.Min(80, JsonRpcProtocol.GetInt(req, "uiaMaxNodes", 48)));
            int uiaBudgetMs = Math.Max(15, Math.Min(250, JsonRpcProtocol.GetInt(req, "uiaBudgetMs", 55)));

            IntPtr fgHwnd;
            string fgTitle, fgProc;
            Screen screen = ResolveTargetScreen(out fgHwnd, out fgTitle, out fgProc);
            Rectangle bounds = screen.Bounds;

            var uiaResult = includeUia ? UiaInspector.StartAsync(fgHwnd, bounds, uiaMaxNodes, uiaBudgetMs) : null;

            Win32Interop.POINT cursorPt;
            Win32Interop.GetCursorPos(out cursorPt);
            int cursorNormX = JsonRpcProtocol.ClampNorm((cursorPt.x - bounds.Left) * 1000.0 / Math.Max(1, bounds.Width));
            int cursorNormY = JsonRpcProtocol.ClampNorm((cursorPt.y - bounds.Top) * 1000.0 / Math.Max(1, bounds.Height));

            long captureTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var swCap = Stopwatch.StartNew();
            byte[] jpegBytes;
            int outW, outH, changedPixels;
            ulong dhash, boardHash = 0, ui2dHash = 0;
            double ocrMs = 0;
            var ocrLines = new List<Dictionary<string, object>>();
            int[] diffBox;
            List<Dictionary<string, object>> elementsSnap;
            List<string> dialogSnap;
            string focusName = "", focusRole = "", focusText = "";
            bool focusIsPassword = false;
            double uiaMs = 0;

            Bitmap resized, zoomPatch;
            var cloak = BeginCaptureCloak();
            try
            {
                CaptureFrameAndOptionalZoom(bounds, maxWidth, includeZoom, cursorNormX, cursorNormY, out resized, out zoomPatch);
            }
            finally
            {
                EndCaptureCloak(cloak);
            }
            using (resized)
            using (zoomPatch)
            {
                outW = resized.Width;
                outH = resized.Height;
                dhash = ScreenImaging.ComputeDHash(resized);
                WinRtBridge.ComputePartitionDHashes(resized, out boardHash, out ui2dHash);
                ScreenImaging.ComputePixelDiff(resized, out changedPixels, out diffBox);
                ScreenImaging.RememberCaptureForegroundSignature(bounds, resized, fgHwnd);

                if (uiaResult != null)
                {
                    uiaResult.JoinAndRead(Math.Max(25, uiaBudgetMs + 20), out elementsSnap, out dialogSnap, out focusName, out focusRole, out focusText, out focusIsPassword, out uiaMs);
                }
                else
                {
                    elementsSnap = new List<Dictionary<string, object>>();
                    dialogSnap = new List<string>();
                }

                if (forceOcr || (includeOcr && elementsSnap.Count < 10))
                {
                    ocrLines = WinRtBridge.RunWin10Ocr(resized, out ocrMs);
                }

                if (includeGrid) ScreenImaging.DrawCoordinateGrid(resized);
                if (includeSom && elementsSnap.Count > 0) ScreenImaging.DrawSomBadges(resized, elementsSnap);
                ScreenImaging.DrawCursorCrosshair(resized, cursorNormX, cursorNormY);
                if (includeZoom && zoomPatch != null) ScreenImaging.StampZoomLoupe(resized, zoomPatch, cursorNormX, cursorNormY);
                jpegBytes = ScreenImaging.EncodeJpeg(resized, quality);
            }
            swCap.Stop();

            int hamming = ScreenImaging.HasLastDHash ? ScreenImaging.HammingDistance(ScreenImaging.LastDHash, dhash) : 64;
            int boardDiff = ScreenImaging.HasLastPartitionHash ? ScreenImaging.HammingDistance(ScreenImaging.LastBoardDHash, boardHash) : 64;
            int ui2dDiff = ScreenImaging.HasLastPartitionHash ? ScreenImaging.HammingDistance(ScreenImaging.LastUi2dDHash, ui2dHash) : 64;
            ScreenImaging.LastDHash = dhash;
            ScreenImaging.HasLastDHash = true;
            ScreenImaging.LastBoardDHash = boardHash;
            ScreenImaging.LastUi2dDHash = ui2dHash;
            ScreenImaging.HasLastPartitionHash = true;

            List<string> openApps, trayApps;
            List<Dictionary<string, object>> openWindows;
            ListAppContext(fgHwnd, out openApps, out trayApps, out openWindows);
            swTotal.Stop();

            uint fgPid = 0;
            if (fgHwnd != IntPtr.Zero) try { Win32Interop.GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }

            return new Dictionary<string, object>
            {
                { "ok", true }, { "frameGen", CurrentFrameGen }, { "captureTs", captureTs },
                { "monitors", Screen.AllScreens.Length }, { "virtualDesktop", GetVirtualDesktopInfo() },
                { "hash", dhash.ToString("x16") }, { "hammingDiff", hamming },
                { "boardHash", boardHash.ToString("x16") }, { "boardDiff", boardDiff },
                { "ui2dHash", ui2dHash.ToString("x16") }, { "ui2dDiff", ui2dDiff },
                { "changedPixels", changedPixels }, { "diffBox", diffBox },
                { "hasZoom", includeZoom }, { "hasGrid", includeGrid }, { "hasSom", includeSom && elementsSnap.Count > 0 },
                { "width", outW }, { "height", outH }, { "bytes", jpegBytes.Length },
                { "jpegBase64", Convert.ToBase64String(jpegBytes) },
                { "monitor", new Dictionary<string, object> { { "left", bounds.Left }, { "top", bounds.Top }, { "width", bounds.Width }, { "height", bounds.Height } } },
                { "cursor", new Dictionary<string, object> { { "x", cursorNormX }, { "y", cursorNormY } } },
                { "foreground", new Dictionary<string, object>
                    {
                        { "title", JsonRpcProtocol.Truncate(fgTitle, 100) }, { "process", fgProc }, { "pid", (int)fgPid },
                        { "handle", fgHwnd.ToInt64().ToString() }, { "focusName", focusName }, { "focusRole", focusRole },
                        { "focusText", focusText }, { "focusIsPassword", focusIsPassword },
                        { "isElevated", Win32Interop.IsWindowElevatedAboveUs(fgHwnd) }
                    }
                },
                { "dialogTexts", dialogSnap }, { "openApps", openApps }, { "openWindows", openWindows },
                { "trayApps", trayApps }, { "elements", elementsSnap }, { "ocrLines", ocrLines },
                { "timingMs", new Dictionary<string, object>
                    {
                        { "captureEncode", Math.Round(swCap.Elapsed.TotalMilliseconds, 1) },
                        { "uia", uiaMs }, { "ocr", ocrMs }, { "total", Math.Round(swTotal.Elapsed.TotalMilliseconds, 1) }
                    }
                }
            };
        }

        private static bool IsSystemAuxTitle(string title)
        {
            if (string.IsNullOrWhiteSpace(title)) return true;
            string low = title.Trim().ToLowerInvariant();
            return low == "default ime" || low == "msctfime ui" || low == "menu" || low == "hintwnd" || low == "无标题" || low.Contains("_tsf_ui");
        }

        private static bool IsShellDesktopOrTaskbarClass(string cls)
        {
            if (string.IsNullOrEmpty(cls)) return false;
            return cls.Equals("Progman", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("WorkerW", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("Shell_SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("NotifyIconOverflowWindow", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("TopLevelWindowForOverflowXamlIsland", StringComparison.OrdinalIgnoreCase);
        }

        internal static void ListAppContext(
            IntPtr fgHwnd,
            out List<string> openApps,
            out List<string> trayApps,
            out List<Dictionary<string, object>> openWindows)
        {
            var seenOpen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenTray = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pidCache = new Dictionary<uint, string>();
            var openList = openApps = new List<string>();
            var trayList = trayApps = new List<string>();
            var winList = openWindows = new List<Dictionary<string, object>>();
            var winMap = new Dictionary<int, IntPtr>();

            Win32Interop.EnumWindows((hWnd, lParam) =>
            {
                var sb = new StringBuilder(160);
                if (Win32Interop.GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
                string rawTitle = sb.ToString();
                if (IsSystemAuxTitle(rawTitle)) return true;
                string cls = Win32Interop.GetWindowClassNameFast(hWnd);
                if (IsShellDesktopOrTaskbarClass(cls)) return true;
                string title = JsonRpcProtocol.Truncate(rawTitle, 36);
                string winTitle = JsonRpcProtocol.Truncate(rawTitle, 68);

                uint pid;
                Win32Interop.GetWindowThreadProcessId(hWnd, out pid);
                string proc = Win32Interop.GetProcessExeNameFast(pid, pidCache);
                if (string.IsNullOrEmpty(proc) || proc == "TextInputHost" || proc == "SystemSettings" || proc.StartsWith("SrpgbNative", StringComparison.OrdinalIgnoreCase)) return true;
                if (proc.Equals("explorer", StringComparison.OrdinalIgnoreCase) && !cls.Equals("CabinetWClass", StringComparison.OrdinalIgnoreCase)) return true;

                bool vis = Win32Interop.IsWindowVisible(hWnd);
                string key = proc == "ApplicationFrameHost" ? ("UWP:" + title) : proc;
                if (vis)
                {
                    if (!Win32Interop.IsWindowCloaked(hWnd))
                    {
                        bool iconic = Win32Interop.IsIconic(hWnd);
                        Win32Interop.RECT wr;
                        Win32Interop.GetWindowRect(hWnd, out wr);
                        if ((iconic || (Math.Max(0, wr.right - wr.left) >= 120 && Math.Max(0, wr.bottom - wr.top) >= 80)) && winList.Count < 16)
                        {
                            int wid = winList.Count + 1;
                            winMap[wid] = hWnd;
                            winList.Add(new Dictionary<string, object>
                            {
                                { "id", wid }, { "handle", hWnd.ToInt64().ToString() }, { "process", proc },
                                { "title", winTitle }, { "active", hWnd == fgHwnd }, { "minimized", iconic }
                            });
                        }
                    }
                    if (seenOpen.Add(key) && openList.Count < 14) openList.Add(proc + "(" + title + ")");
                }
                else
                {
                    Win32Interop.RECT r;
                    Win32Interop.GetWindowRect(hWnd, out r);
                    if (Math.Max(0, r.right - r.left) >= 120 && Math.Max(0, r.bottom - r.top) >= 100 && r.left > -10000 && r.top > -10000 &&
                        !proc.Equals("explorer", StringComparison.OrdinalIgnoreCase) && !proc.Equals("WidgetBoard", StringComparison.OrdinalIgnoreCase) &&
                        !proc.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase) && !proc.Equals("ShellExperienceHost", StringComparison.OrdinalIgnoreCase) &&
                        !seenOpen.Contains(key) && seenTray.Add(key) && trayList.Count < 8)
                    {
                        trayList.Add(proc + "(" + title + ")");
                    }
                }
                return true;
            }, IntPtr.Zero);

            LastWindowMap = winMap;
        }

        internal static bool ActivateExistingWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero || !Win32Interop.IsWindow(hWnd)) return false;
            try
            {
                Win32Interop.ShowWindow(hWnd, Win32Interop.IsIconic(hWnd) ? Win32Interop.SW_RESTORE : Win32Interop.SW_SHOW);
                IntPtr curFg = Win32Interop.GetForegroundWindow();
                uint fgTid = 0, tgtTid = 0, curTid = Win32Interop.GetCurrentThreadId(), tmpPid;
                if (curFg != IntPtr.Zero) fgTid = Win32Interop.GetWindowThreadProcessId(curFg, out tmpPid);
                tgtTid = Win32Interop.GetWindowThreadProcessId(hWnd, out tmpPid);
                bool attachedFg = false, attachedTgt = false;
                try
                {
                    if (fgTid != 0 && fgTid != curTid) attachedFg = Win32Interop.AttachThreadInput(curTid, fgTid, true);
                    if (tgtTid != 0 && tgtTid != curTid) attachedTgt = Win32Interop.AttachThreadInput(curTid, tgtTid, true);
                    Win32Interop.BringWindowToTop(hWnd);
                    Win32Interop.SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attachedTgt) Win32Interop.AttachThreadInput(curTid, tgtTid, false);
                    if (attachedFg) Win32Interop.AttachThreadInput(curTid, fgTid, false);
                }
                Thread.Sleep(110);
                return Win32Interop.GetForegroundWindow() == hWnd || Win32Interop.IsWindowVisible(hWnd);
            }
            catch { return false; }
        }

        private static Dictionary<string, object> GetVirtualDesktopInfo()
        {
            int count = 1, index = 1;
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops", false))
                {
                    if (key != null)
                    {
                        var ids = key.GetValue("VirtualDesktopIDs") as byte[];
                        var cur = key.GetValue("CurrentVirtualDesktop") as byte[];
                        if (ids != null && ids.Length >= 16)
                        {
                            count = ids.Length / 16;
                            if (cur != null && cur.Length == 16)
                            {
                                for (int i = 0; i + 16 <= ids.Length; i += 16)
                                {
                                    bool eq = true;
                                    for (int j = 0; j < 16; j++) if (ids[i + j] != cur[j]) { eq = false; break; }
                                    if (eq) { index = (i / 16) + 1; break; }
                                }
                            }
                        }
                    }
                }
            }
            catch { }
            return new Dictionary<string, object> { { "index", index }, { "count", count } };
        }
    }
}
