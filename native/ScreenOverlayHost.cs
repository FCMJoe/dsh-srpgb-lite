using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace SrpgbNative
{
    internal sealed class OverlayShapeSpec
    {
        public string Type;
        public Point P1;
        public Point P2;
        public int NormX1;
        public int NormY1;
        public int NormX2;
        public int NormY2;
        public int RadiusPx;
        public int RxPx;
        public int RyPx;
        public float StrokeWidth;
        public int FillAlpha;
        public Color Color;
        public string Label;
        public long CreatedAtMs;
        public int TtlMs;
        public long ExpiresAtMs;
        public List<Point> Points = new List<Point>();
    }

    internal struct OverlayRenderStats
    {
        public double RenderMs;
        public int BitmapWidth;
        public int BitmapHeight;
        public int WindowLeft;
        public int WindowTop;
    }

    internal static class OverlayCommands
    {
        internal static Rectangle ResolveOverlayMonitorBounds()
        {
            if (!ScreenCapture.LastMonitorBounds.IsEmpty && ScreenCapture.LastMonitorBounds.Width > 0 && ScreenCapture.LastMonitorBounds.Height > 0)
            {
                return ScreenCapture.LastMonitorBounds;
            }
            return Screen.PrimaryScreen.Bounds;
        }

        internal static Point NormToScreenPoint(int normX, int normY, Rectangle b)
        {
            int nx = JsonRpcProtocol.ClampNorm(normX);
            int ny = JsonRpcProtocol.ClampNorm(normY);
            int px = b.Left + (int)Math.Round((nx / 1000.0) * Math.Max(1, b.Width - 1));
            int py = b.Top + (int)Math.Round((ny / 1000.0) * Math.Max(1, b.Height - 1));
            return new Point(px, py);
        }

        internal static Point ScreenToNormPoint(int screenX, int screenY, Rectangle b)
        {
            int nx = JsonRpcProtocol.ClampNorm((int)Math.Round(((screenX - b.Left) * 1000.0) / Math.Max(1, b.Width - 1)));
            int ny = JsonRpcProtocol.ClampNorm((int)Math.Round(((screenY - b.Top) * 1000.0) / Math.Max(1, b.Height - 1)));
            return new Point(nx, ny);
        }

        internal static Color ParseOverlayColor(string hex, Color fallback)
        {
            if (string.IsNullOrWhiteSpace(hex)) return fallback;
            string s = hex.Trim();
            if (s.StartsWith("#")) s = s.Substring(1);
            try
            {
                if (s.Length == 6)
                {
                    return Color.FromArgb(255, Convert.ToInt32(s.Substring(0, 2), 16), Convert.ToInt32(s.Substring(2, 2), 16), Convert.ToInt32(s.Substring(4, 2), 16));
                }
                if (s.Length == 8)
                {
                    return Color.FromArgb(Convert.ToInt32(s.Substring(0, 2), 16), Convert.ToInt32(s.Substring(2, 2), 16), Convert.ToInt32(s.Substring(4, 2), 16), Convert.ToInt32(s.Substring(6, 2), 16));
                }
            }
            catch { }
            return fallback;
        }

        private static ScreenOverlayHost EnsureOverlayHost()
        {
            if (Program.OverlayHost == null)
            {
                Program.OverlayHost = new ScreenOverlayHost(JsonRpcProtocol.Emit, InputHooks.SetAnnotateInteractive);
            }
            return Program.OverlayHost;
        }

        private static List<OverlayShapeSpec> ParseOverlayShapes(Dictionary<string, object> req, Rectangle monBounds, out List<Dictionary<string, object>> mappedPoints)
        {
            mappedPoints = new List<Dictionary<string, object>>();
            var list = new List<OverlayShapeSpec>();
            object raw;
            if (req == null || !req.TryGetValue("shapes", out raw) || raw == null) return list;
            var arr = raw as System.Collections.IEnumerable;
            if (arr == null || raw is string) return list;

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            foreach (var item in arr)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string type = JsonRpcProtocol.GetString(d, "type", "ripple").Trim().ToLowerInvariant();
                if (string.IsNullOrEmpty(type)) type = "ripple";

                var sp = new OverlayShapeSpec
                {
                    Type = type,
                    Label = JsonRpcProtocol.GetString(d, "label", JsonRpcProtocol.GetString(d, "text", "")),
                    Color = ParseOverlayColor(JsonRpcProtocol.GetString(d, "color", ""), type == "box" || type == "rect" ? Color.FromArgb(255, 56, 189, 248) : Color.FromArgb(255, 16, 185, 129)),
                    StrokeWidth = Math.Max(1f, Math.Min(24f, (float)JsonRpcProtocol.GetDouble(d, "strokeWidth", 3.0))),
                    FillAlpha = Math.Max(0, Math.Min(255, JsonRpcProtocol.GetInt(d, "fillAlpha", type == "dot" ? 255 : 28))),
                    RadiusPx = Math.Max(4, Math.Min(300, JsonRpcProtocol.GetInt(d, "radius", 24))),
                    CreatedAtMs = nowMs
                };
                int ttl = JsonRpcProtocol.GetInt(d, "ttlMs", 0);
                sp.TtlMs = Math.Max(0, Math.Min(600000, ttl));
                sp.ExpiresAtMs = sp.TtlMs > 0 ? (nowMs + sp.TtlMs) : 0;

                if (type == "box" || type == "rect" || type == "arrow" || type == "line" || type == "drag")
                {
                    int nx1 = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "x1", JsonRpcProtocol.GetInt(d, "x", 500)));
                    int ny1 = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "y1", JsonRpcProtocol.GetInt(d, "y", 500)));
                    int nx2 = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "x2", nx1));
                    int ny2 = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "y2", ny1));
                    sp.P1 = NormToScreenPoint(nx1, ny1, monBounds);
                    sp.P2 = NormToScreenPoint(nx2, ny2, monBounds);
                    sp.NormX1 = nx1; sp.NormY1 = ny1; sp.NormX2 = nx2; sp.NormY2 = ny2;
                    mappedPoints.Add(new Dictionary<string, object>
                    {
                        { "type", type }, { "normX1", nx1 }, { "normY1", ny1 }, { "screenX1", sp.P1.X }, { "screenY1", sp.P1.Y },
                        { "normX2", nx2 }, { "normY2", ny2 }, { "screenX2", sp.P2.X }, { "screenY2", sp.P2.Y }
                    });
                }
                else if (type == "polyline")
                {
                    object rawPts;
                    if (d.TryGetValue("points", out rawPts) && rawPts != null && !(rawPts is string))
                    {
                        var ptArr = rawPts as System.Collections.IEnumerable;
                        if (ptArr != null)
                        {
                            foreach (var ptObj in ptArr)
                            {
                                var pd = ptObj as Dictionary<string, object>;
                                if (pd == null) continue;
                                sp.Points.Add(NormToScreenPoint(JsonRpcProtocol.GetInt(pd, "x", 500), JsonRpcProtocol.GetInt(pd, "y", 500), monBounds));
                            }
                        }
                    }
                    if (sp.Points.Count < 2) continue;
                }
                else
                {
                    int nx = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "x", 500));
                    int ny = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(d, "y", 500));
                    Point p = NormToScreenPoint(nx, ny, monBounds);
                    sp.P1 = p; sp.P2 = p; sp.NormX1 = nx; sp.NormY1 = ny; sp.NormX2 = nx; sp.NormY2 = ny;
                    sp.RxPx = Math.Max(4, Math.Min(400, JsonRpcProtocol.GetInt(d, "rx", sp.RadiusPx)));
                    sp.RyPx = Math.Max(4, Math.Min(400, JsonRpcProtocol.GetInt(d, "ry", sp.RadiusPx)));
                    mappedPoints.Add(new Dictionary<string, object>
                    {
                        { "type", type }, { "normX", nx }, { "normY", ny }, { "screenX", p.X }, { "screenY", p.Y }
                    });
                }
                list.Add(sp);
            }
            return list;
        }

        internal static Dictionary<string, object> HandleOverlayDraw(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            string layer = JsonRpcProtocol.GetString(req, "layer", "hud").Trim().ToLowerInvariant();
            bool replace = JsonRpcProtocol.GetBool(req, "replace", false);
            bool sync = JsonRpcProtocol.GetBool(req, "sync", false);
            Rectangle monBounds = ResolveOverlayMonitorBounds();
            List<Dictionary<string, object>> mapped;
            var shapes = ParseOverlayShapes(req, monBounds, out mapped);
            var stats = EnsureOverlayHost().DrawShapes(layer, shapes, replace, sync, monBounds);
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true }, { "layer", layer }, { "count", shapes.Count }, { "sync", sync },
                { "excludeFromCapture", layer != "annotation" },
                { "monitor", new Dictionary<string, object> { { "left", monBounds.Left }, { "top", monBounds.Top }, { "width", monBounds.Width }, { "height", monBounds.Height } } },
                { "mapped", mapped }, { "renderMs", stats.RenderMs }, { "bitmapWidth", stats.BitmapWidth },
                { "bitmapHeight", stats.BitmapHeight }, { "windowLeft", stats.WindowLeft }, { "windowTop", stats.WindowTop },
                { "totalMs", Math.Round(sw.Elapsed.TotalMilliseconds, 2) }
            };
        }

        internal static Dictionary<string, object> HandleOverlayAnnotate(Dictionary<string, object> req)
        {
            bool active = JsonRpcProtocol.GetBool(req, "active", true);
            Color color = ParseOverlayColor(JsonRpcProtocol.GetString(req, "color", "#ef4444"), Color.FromArgb(255, 239, 68, 68));
            float strokeWidth = Math.Max(1.5f, Math.Min(16f, (float)JsonRpcProtocol.GetDouble(req, "strokeWidth", 4.0)));
            bool autoExit = JsonRpcProtocol.GetBool(req, "autoExitOnRelease", true);
            Rectangle monBounds = ResolveOverlayMonitorBounds();
            EnsureOverlayHost().SetAnnotateMode(active, color, strokeWidth, autoExit, monBounds);
            return new Dictionary<string, object>
            {
                { "ok", true }, { "active", active },
                { "monitor", new Dictionary<string, object> { { "left", monBounds.Left }, { "top", monBounds.Top }, { "width", monBounds.Width }, { "height", monBounds.Height } } }
            };
        }

        internal static Dictionary<string, object> HandleOverlayClear(Dictionary<string, object> req)
        {
            string layer = JsonRpcProtocol.GetString(req, "layer", "all").Trim().ToLowerInvariant();
            if (Program.OverlayHost != null) Program.OverlayHost.Clear(layer);
            return new Dictionary<string, object> { { "ok", true }, { "layer", layer } };
        }

        internal static Dictionary<string, object> HandleOverlayStatus()
        {
            Rectangle monBounds = ResolveOverlayMonitorBounds();
            float dpiScale = 1.0f;
            try { using (var g = Graphics.FromHwnd(IntPtr.Zero)) dpiScale = g.DpiX / 96.0f; } catch { }
            var status = Program.OverlayHost != null
                ? Program.OverlayHost.GetStatus(monBounds)
                : new Dictionary<string, object>
                {
                    { "hudCount", 0 }, { "annotationCount", 0 }, { "annotateInteractive", false }, { "annotations", new List<object>() }
                };
            status["ok"] = true;
            status["dpiScale"] = Math.Round(dpiScale, 2);
            status["monitor"] = new Dictionary<string, object> { { "left", monBounds.Left }, { "top", monBounds.Top }, { "width", monBounds.Width }, { "height", monBounds.Height } };
            return status;
        }

        internal static Dictionary<string, object> HandleOverlayProbe(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            Rectangle b = ResolveOverlayMonitorBounds();
            int nx = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(req, "x", 500));
            int ny = JsonRpcProtocol.ClampNorm(JsonRpcProtocol.GetInt(req, "y", 500));
            int radiusPx = Math.Max(8, Math.Min(160, JsonRpcProtocol.GetInt(req, "radiusPx", 48)));
            Color target = ParseOverlayColor(JsonRpcProtocol.GetString(req, "color", "#ff00ff"), Color.FromArgb(255, 255, 0, 255));
            int tol = Math.Max(1, Math.Min(120, JsonRpcProtocol.GetInt(req, "tolerance", 35)));

            Point expected = NormToScreenPoint(nx, ny, b);
            int left = Math.Max(b.Left, expected.X - radiusPx);
            int top = Math.Max(b.Top, expected.Y - radiusPx);
            int w = Math.Max(1, Math.Min(b.Right, expected.X + radiusPx + 1) - left);
            int h = Math.Max(1, Math.Min(b.Bottom, expected.Y + radiusPx + 1) - top);

            int matched = 0;
            double sumX = 0, sumY = 0;
            IntPtr desktopDc = Win32Interop.GetDC(IntPtr.Zero);
            IntPtr memDc = Win32Interop.CreateCompatibleDC(desktopDc);
            IntPtr hBmp = Win32Interop.CreateCompatibleBitmap(desktopDc, w, h);
            IntPtr oldObj = Win32Interop.SelectObject(memDc, hBmp);
            try
            {
                Win32Interop.BitBlt(memDc, 0, 0, w, h, desktopDc, left, top, Win32Interop.SRCCOPY);
                using (var bmp = Image.FromHbitmap(hBmp))
                {
                    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                    try
                    {
                        byte[] buf = new byte[bd.Stride * h];
                        Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
                        for (int py = 0; py < h; py++)
                        {
                            int row = py * bd.Stride;
                            for (int px = 0; px < w; px++)
                            {
                                int idx = row + px * 4;
                                if (Math.Abs(buf[idx + 2] - target.R) <= tol && Math.Abs(buf[idx + 1] - target.G) <= tol && Math.Abs(buf[idx] - target.B) <= tol)
                                {
                                    matched++; sumX += (left + px); sumY += (top + py);
                                }
                            }
                        }
                    }
                    finally { bmp.UnlockBits(bd); }
                }
            }
            finally
            {
                Win32Interop.SelectObject(memDc, oldObj);
                Win32Interop.DeleteObject(hBmp);
                Win32Interop.DeleteDC(memDc);
                Win32Interop.ReleaseDC(IntPtr.Zero, desktopDc);
            }

            sw.Stop();
            double cx = matched > 0 ? (sumX / matched) : -1;
            double cy = matched > 0 ? (sumY / matched) : -1;
            double errPx = matched > 0 ? Math.Sqrt((cx - expected.X) * (cx - expected.X) + (cy - expected.Y) * (cy - expected.Y)) : -1;
            return new Dictionary<string, object>
            {
                { "ok", true }, { "normX", nx }, { "normY", ny },
                { "expectedScreenX", expected.X }, { "expectedScreenY", expected.Y },
                { "matchedPixels", matched },
                { "centroidScreenX", matched > 0 ? Math.Round(cx, 2) : -1 },
                { "centroidScreenY", matched > 0 ? Math.Round(cy, 2) : -1 },
                { "errorPx", matched > 0 ? Math.Round(errPx, 3) : -1 },
                { "probeMs", Math.Round(sw.Elapsed.TotalMilliseconds, 2) }
            };
        }
    }

    internal sealed class ScreenOverlayHost : IDisposable
    {
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool> _onAnnotateInteractive;
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private readonly Thread _uiThread;
        private LayeredOverlayForm _hudForm;
        private LayeredOverlayForm _annotateForm;
        private bool _disposed;

        public ScreenOverlayHost(Action<Dictionary<string, object>> emit, Action<bool> onAnnotateInteractive)
        {
            _emit = emit;
            _onAnnotateInteractive = onAnnotateInteractive;
            _uiThread = new Thread(() =>
            {
                Application.EnableVisualStyles();
                _hudForm = new LayeredOverlayForm(true, _emit, null);
                _annotateForm = new LayeredOverlayForm(false, _emit, _onAnnotateInteractive);
                IntPtr h1 = _hudForm.Handle;
                IntPtr h2 = _annotateForm.Handle;
                if (h1 == IntPtr.Zero || h2 == IntPtr.Zero) { }
                _ready.Set();
                Application.Run();
            });
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.IsBackground = true;
            _uiThread.Name = "SrpgbScreenOverlayUI";
            _uiThread.Start();
            _ready.Wait(2500);
        }

        public bool CloakHudForCapture()
        {
            if (_disposed || _hudForm == null || _hudForm.IsDisposed) return false;
            if (Win32Interop.IsRecordVisible || _hudForm.CaptureExcludedByOs) return false;
            bool hidden = false;
            try
            {
                if (_hudForm.InvokeRequired) _hudForm.Invoke((Action)(() => hidden = _hudForm.CloakForCapture()));
                else hidden = _hudForm.CloakForCapture();
            }
            catch { return false; }
            return hidden;
        }

        public void UncloakHudAfterCapture()
        {
            if (_disposed || _hudForm == null || _hudForm.IsDisposed) return;
            try
            {
                if (_hudForm.InvokeRequired) _hudForm.Invoke((Action)(() => _hudForm.UncloakAfterCapture()));
                else _hudForm.UncloakAfterCapture();
            }
            catch { }
        }

        public OverlayRenderStats DrawShapes(string layer, List<OverlayShapeSpec> shapes, bool replace, bool sync, Rectangle monBounds)
        {
            var stats = new OverlayRenderStats();
            if (_disposed) return stats;
            var form = (layer == "annotation") ? _annotateForm : _hudForm;
            if (form == null || form.IsDisposed) return stats;
            try
            {
                if (sync) form.Invoke((Action)(() => stats = form.AddOrReplaceShapes(shapes, replace, monBounds)));
                else form.BeginInvoke((Action)(() => form.AddOrReplaceShapes(shapes, replace, monBounds)));
            }
            catch { }
            return stats;
        }

        public void SetAnnotateMode(bool active, Color color, float strokeWidth, bool autoExit, Rectangle monBounds)
        {
            if (_disposed || _annotateForm == null || _annotateForm.IsDisposed) return;
            try { _annotateForm.BeginInvoke((Action)(() => _annotateForm.SetInteractiveDrawing(active, color, strokeWidth, autoExit, monBounds))); }
            catch { }
        }

        public void Clear(string layer)
        {
            if (_disposed) return;
            if ((layer == "all" || layer == "hud") && _hudForm != null && !_hudForm.IsDisposed)
                try { _hudForm.BeginInvoke((Action)(() => _hudForm.ClearShapes())); } catch { }
            if ((layer == "all" || layer == "annotation") && _annotateForm != null && !_annotateForm.IsDisposed)
                try { _annotateForm.BeginInvoke((Action)(() => _annotateForm.ClearShapes())); } catch { }
        }

        public Dictionary<string, object> GetStatus(Rectangle monBounds)
        {
            int hudCount = 0, annCount = 0;
            bool interactive = false;
            var annBoxes = new List<Dictionary<string, object>>();
            if (!_disposed && _hudForm != null && !_hudForm.IsDisposed)
            {
                try
                {
                    _hudForm.Invoke((Action)(() =>
                    {
                        hudCount = _hudForm.ActiveShapeCount;
                        annCount = _annotateForm != null ? _annotateForm.ActiveShapeCount : 0;
                        interactive = _annotateForm != null && _annotateForm.InteractiveDrawing;
                        if (_annotateForm != null) annBoxes = _annotateForm.GetNormalizedSummaries(monBounds);
                    }));
                }
                catch { }
            }
            return new Dictionary<string, object>
            {
                { "hudCount", hudCount }, { "annotationCount", annCount },
                { "annotateInteractive", interactive }, { "annotations", annBoxes }
            };
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (_hudForm != null && !_hudForm.IsDisposed)
                {
                    _hudForm.BeginInvoke((Action)(() =>
                    {
                        if (_annotateForm != null && !_annotateForm.IsDisposed) { _annotateForm.ClearShapes(); _annotateForm.Close(); }
                        _hudForm.ClearShapes();
                        _hudForm.Close();
                        Application.ExitThread();
                    }));
                }
            }
            catch { }
        }
    }
}
