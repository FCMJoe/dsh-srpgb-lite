using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Windows.Forms;

namespace SrpgbNative
{
    internal sealed class LayeredOverlayForm : Form
    {
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        private readonly bool _excludeFromCapture;
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool> _onInteractiveChanged;
        private readonly List<OverlayShapeSpec> _shapes = new List<OverlayShapeSpec>();
        private readonly System.Windows.Forms.Timer _animTimer;

        private Rectangle _monitorBounds = Screen.PrimaryScreen.Bounds;
        private bool _interactive = false;
        private bool _autoExitOnRelease = true;
        private bool _drawingStroke = false;
        private Color _penColor = Color.FromArgb(255, 239, 68, 68);
        private float _penWidth = 4.0f;
        private OverlayShapeSpec _activeStroke = null;
        private long _lastInteractiveRenderMs = 0;
        private bool _shown = false;
        private volatile bool _captureExcludedByOs = false;
        private bool _cloakedForCapture = false;
        private bool _renderPendingAfterUncloak = false;
        private Bitmap _lastRenderedBitmap = null;
        private Point _lastRenderedLocation = Point.Empty;

        public int ActiveShapeCount { get { return _shapes.Count; } }
        public bool InteractiveDrawing { get { return _interactive; } }
        public bool CaptureExcludedByOs { get { return _captureExcludedByOs; } }

        public LayeredOverlayForm(bool excludeFromCapture, Action<Dictionary<string, object>> emit, Action<bool> onInteractiveChanged)
        {
            _excludeFromCapture = excludeFromCapture;
            _emit = emit;
            _onInteractiveChanged = onInteractiveChanged;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(1, 1);

            _animTimer = new System.Windows.Forms.Timer { Interval = 33 };
            _animTimer.Tick += OnAnimTick;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (_excludeFromCapture)
            {
                _captureExcludedByOs = Win32Interop.SetCaptureExcluded(Handle, true);
            }
            else
            {
                _captureExcludedByOs = false;
                Win32Interop.SetCaptureExcluded(Handle, false);
            }
        }

        public bool CloakForCapture()
        {
            if (!_excludeFromCapture || _captureExcludedByOs || Win32Interop.IsRecordVisible) return false;
            if (!_shown || !IsHandleCreated) return false;
            if (!Win32Interop.IsWindowVisible(Handle)) return false;
            _cloakedForCapture = true;
            Win32Interop.SetWindowPos(
                Handle,
                IntPtr.Zero,
                0, 0, 0, 0,
                Win32Interop.SWP_HIDEWINDOW | Win32Interop.SWP_NOMOVE | Win32Interop.SWP_NOSIZE | Win32Interop.SWP_NOZORDER | Win32Interop.SWP_NOACTIVATE);
            return true;
        }

        public void UncloakAfterCapture()
        {
            if (!_cloakedForCapture) return;
            _cloakedForCapture = false;
            if (!_shown || !IsHandleCreated)
            {
                _renderPendingAfterUncloak = false;
                return;
            }
            Win32Interop.SetWindowPos(
                Handle,
                IntPtr.Zero,
                0, 0, 0, 0,
                Win32Interop.SWP_SHOWWINDOW | Win32Interop.SWP_NOMOVE | Win32Interop.SWP_NOSIZE | Win32Interop.SWP_NOZORDER | Win32Interop.SWP_NOACTIVATE);
            if (_renderPendingAfterUncloak)
            {
                _renderPendingAfterUncloak = false;
                RenderNow();
            }
            else if (_lastRenderedBitmap != null)
            {
                Win32Interop.ApplyLayeredBitmap(Handle, _lastRenderedBitmap, _lastRenderedLocation);
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE) { m.Result = new IntPtr(MA_NOACTIVATE); return; }
            base.WndProc(ref m);
        }

        public OverlayRenderStats AddOrReplaceShapes(List<OverlayShapeSpec> incoming, bool replace, Rectangle monBounds)
        {
            _monitorBounds = monBounds;
            if (replace) _shapes.Clear();
            if (incoming != null && incoming.Count > 0)
            {
                _shapes.AddRange(incoming);
                if (_shapes.Count > 64) _shapes.RemoveRange(0, _shapes.Count - 64);
            }
            var stats = RenderNow();
            UpdateTimerState();
            return stats;
        }

        public void SetInteractiveDrawing(bool active, Color color, float strokeWidth, bool autoExit, Rectangle monBounds)
        {
            _monitorBounds = monBounds;
            _penColor = color;
            _penWidth = strokeWidth;
            _autoExitOnRelease = autoExit;
            _interactive = active;
            _drawingStroke = false;
            _activeStroke = null;

            Win32Interop.SetWindowClickThrough(Handle, !active);
            if (_onInteractiveChanged != null) _onInteractiveChanged(active);

            Cursor = active ? Cursors.Cross : Cursors.Default;
            RenderNow();
            UpdateTimerState();
        }

        public void ClearShapes()
        {
            _shapes.Clear();
            _drawingStroke = false;
            _activeStroke = null;
            if (_interactive)
            {
                _interactive = false;
                Win32Interop.SetWindowClickThrough(Handle, true);
                if (_onInteractiveChanged != null) _onInteractiveChanged(false);
            }
            _animTimer.Stop();
            _cloakedForCapture = false;
            _renderPendingAfterUncloak = false;
            if (_shown) { _shown = false; Hide(); }
        }

        public List<Dictionary<string, object>> GetNormalizedSummaries(Rectangle monBounds)
        {
            var outList = new List<Dictionary<string, object>>();
            foreach (var sp in _shapes)
            {
                Rectangle r = ComputeShapeScreenRect(sp, 1.0f);
                if (r.IsEmpty) continue;
                Point tl = OverlayCommands.ScreenToNormPoint(r.Left, r.Top, monBounds);
                Point br = OverlayCommands.ScreenToNormPoint(r.Right, r.Bottom, monBounds);
                Point ct = OverlayCommands.ScreenToNormPoint(r.Left + r.Width / 2, r.Top + r.Height / 2, monBounds);
                outList.Add(new Dictionary<string, object>
                {
                    { "type", sp.Type }, { "x1", tl.X }, { "y1", tl.Y }, { "x2", br.X }, { "y2", br.Y },
                    { "cx", ct.X }, { "cy", ct.Y }, { "x", ct.X }, { "y", ct.Y },
                    { "box", new int[] { tl.X, tl.Y, br.X, br.Y } }, { "label", sp.Label ?? "" }
                });
            }
            return outList;
        }

        private void OnAnimTick(object sender, EventArgs e)
        {
            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            int before = _shapes.Count;
            _shapes.RemoveAll(s => s.ExpiresAtMs > 0 && nowMs >= s.ExpiresAtMs);
            if (_shapes.Count == 0 && !_interactive)
            {
                _animTimer.Stop();
                _cloakedForCapture = false;
                _renderPendingAfterUncloak = false;
                if (_shown) { _shown = false; Hide(); }
                return;
            }
            bool anyAnimated = _shapes.Exists(s => s.ExpiresAtMs > 0);
            if (anyAnimated || _shapes.Count != before) RenderNow();
            if (!anyAnimated) _animTimer.Stop();
        }

        private void UpdateTimerState()
        {
            bool needTimer = _shapes.Exists(s => s.ExpiresAtMs > 0);
            if (needTimer && !_animTimer.Enabled) _animTimer.Start();
            else if (!needTimer && _animTimer.Enabled) _animTimer.Stop();
        }

        private float GetDpiScale()
        {
            try { using (var g = Graphics.FromHwnd(IntPtr.Zero)) return Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96.0f)); }
            catch { return 1.0f; }
        }

        private Rectangle ComputeShapeScreenRect(OverlayShapeSpec sp, float dpi)
        {
            int pad = (int)Math.Ceiling(Math.Max(18f, sp.StrokeWidth * 3f + 12f) * dpi);
            int labelExtraW = string.IsNullOrEmpty(sp.Label) ? 0 : (int)Math.Ceiling((Math.Min(sp.Label.Length, 28) * 14 + 36) * dpi);
            int labelExtraH = string.IsNullOrEmpty(sp.Label) ? 0 : (int)Math.Ceiling(32 * dpi);

            if (sp.Type == "polyline" && sp.Points.Count > 0)
            {
                int minX = int.MaxValue, minY = int.MaxValue, maxX = int.MinValue, maxY = int.MinValue;
                foreach (var pt in sp.Points)
                {
                    if (pt.X < minX) minX = pt.X; if (pt.Y < minY) minY = pt.Y;
                    if (pt.X > maxX) maxX = pt.X; if (pt.Y > maxY) maxY = pt.Y;
                }
                return Rectangle.FromLTRB(minX - pad, minY - pad - labelExtraH, maxX + pad + labelExtraW, maxY + pad);
            }
            if (sp.Type == "box" || sp.Type == "rect" || sp.Type == "arrow" || sp.Type == "line" || sp.Type == "drag")
            {
                return Rectangle.FromLTRB(Math.Min(sp.P1.X, sp.P2.X) - pad, Math.Min(sp.P1.Y, sp.P2.Y) - pad - labelExtraH,
                    Math.Max(sp.P1.X, sp.P2.X) + pad + labelExtraW, Math.Max(sp.P1.Y, sp.P2.Y) + pad);
            }
            if (sp.Type == "circle" || sp.Type == "ellipse")
            {
                int rx = Math.Max(4, sp.RxPx) + pad, ry = Math.Max(4, sp.RyPx) + pad;
                return Rectangle.FromLTRB(sp.P1.X - rx, sp.P1.Y - ry - labelExtraH, sp.P1.X + rx + labelExtraW, sp.P1.Y + ry);
            }
            if (sp.Type == "text")
            {
                int w = Math.Max((int)(120 * dpi), labelExtraW + pad * 2);
                int h = Math.Max((int)(40 * dpi), labelExtraH + pad);
                return new Rectangle(sp.P1.X - pad, sp.P1.Y - h / 2, w, h);
            }
            int r = Math.Max(16, (int)Math.Ceiling(sp.RadiusPx * 1.9f)) + pad;
            return Rectangle.FromLTRB(sp.P1.X - r, sp.P1.Y - r - labelExtraH, sp.P1.X + r + labelExtraW, sp.P1.Y + r);
        }

        private Rectangle ComputeCanvasBounds(float dpi)
        {
            if (_interactive) return _monitorBounds;
            Rectangle union = Rectangle.Empty;
            foreach (var sp in _shapes)
            {
                Rectangle r = ComputeShapeScreenRect(sp, dpi);
                if (!r.IsEmpty) union = union.IsEmpty ? r : Rectangle.Union(union, r);
            }
            if (union.IsEmpty) return Rectangle.Empty;
            union.Intersect(_monitorBounds);
            return (union.Width < 2 || union.Height < 2) ? Rectangle.Empty : union;
        }

        private OverlayRenderStats RenderNow()
        {
            var stats = new OverlayRenderStats();
            if (_cloakedForCapture)
            {
                _renderPendingAfterUncloak = true;
                return stats;
            }
            var sw = Stopwatch.StartNew();
            float dpi = GetDpiScale();
            Rectangle canvas = ComputeCanvasBounds(dpi);
            if (canvas.IsEmpty)
            {
                if (_shown) { _shown = false; Hide(); }
                sw.Stop();
                stats.RenderMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return stats;
            }

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            using (var bmp = new Bitmap(canvas.Width, canvas.Height, PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(_interactive ? Color.FromArgb(4, 15, 23, 42) : Color.FromArgb(0, 0, 0, 0));

                    if (_interactive) DrawInteractiveBanner(g, canvas, dpi);
                    g.TranslateTransform(-canvas.Left + 0.5f, -canvas.Top + 0.5f);
                    foreach (var sp in _shapes) DrawShape(g, sp, nowMs, dpi);
                }

                if (!_shown)
                {
                    Win32Interop.ShowTopMostNoActivate(Handle, canvas);
                    _shown = true;
                    if (_excludeFromCapture && !_captureExcludedByOs && !Win32Interop.IsRecordVisible)
                    {
                        _captureExcludedByOs = Win32Interop.SetCaptureExcluded(Handle, true);
                    }
                }
                Win32Interop.ApplyLayeredBitmap(Handle, bmp, canvas.Location);
                if (_lastRenderedBitmap != null) { try { _lastRenderedBitmap.Dispose(); } catch { } }
                _lastRenderedBitmap = (Bitmap)bmp.Clone();
                _lastRenderedLocation = canvas.Location;
            }

            sw.Stop();
            stats.RenderMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
            stats.BitmapWidth = canvas.Width;
            stats.BitmapHeight = canvas.Height;
            stats.WindowLeft = canvas.Left;
            stats.WindowTop = canvas.Top;
            return stats;
        }

        private static void DrawInteractiveBanner(Graphics g, Rectangle canvas, float dpi)
        {
            using (var borderPen = new Pen(Color.FromArgb(215, 56, 189, 248), Math.Max(3f, 3f * dpi)))
            {
                g.DrawRectangle(borderPen, 2, 2, canvas.Width - 5, canvas.Height - 5);
            }
            const string banner = "✏️ 屏幕画圈模式：按住左键圈出目标 · 松手即让 AI 看见并恢复鼠标穿透 · 右键撤销 · Esc 清空";
            using (var font = new Font("Microsoft YaHei UI", 12.5f * dpi, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                SizeF sz = g.MeasureString(banner, font);
                float bw = sz.Width + 28 * dpi, bh = sz.Height + 14 * dpi;
                float bx = Math.Max(12, (canvas.Width - bw) / 2f), by = 14 * dpi;
                using (var bg = new SolidBrush(Color.FromArgb(228, 15, 23, 42)))
                using (var bd = new Pen(Color.FromArgb(220, 56, 189, 248), 1.5f * dpi))
                using (var fg = new SolidBrush(Color.FromArgb(255, 241, 245, 249)))
                {
                    g.FillRectangle(bg, bx, by, bw, bh);
                    g.DrawRectangle(bd, bx, by, bw, bh);
                    g.DrawString(banner, font, fg, bx + 14 * dpi, by + 7 * dpi);
                }
            }
        }

        private void DrawShape(Graphics g, OverlayShapeSpec sp, long nowMs, float dpi)
        {
            float progress = 0f, fade = 1.0f;
            if (sp.ExpiresAtMs > 0 && sp.TtlMs > 0)
            {
                progress = Math.Max(0f, Math.Min(1f, (float)(nowMs - sp.CreatedAtMs) / sp.TtlMs));
                fade = progress < 0.65f ? 1.0f : Math.Max(0.05f, 1.0f - (progress - 0.65f) / 0.35f);
            }
            int alpha = Math.Max(12, Math.Min(255, (int)Math.Round(sp.Color.A * fade)));
            Color mainColor = Color.FromArgb(alpha, sp.Color.R, sp.Color.G, sp.Color.B);
            Color glowColor = Color.FromArgb(Math.Max(8, alpha / 3), sp.Color.R, sp.Color.G, sp.Color.B);

            if (sp.Type == "dot")
            {
                int r = Math.Max(4, sp.RadiusPx);
                using (var br = new SolidBrush(mainColor)) g.FillEllipse(br, sp.P1.X - r, sp.P1.Y - r, r * 2, r * 2);
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X + r + 6, sp.P1.Y - 12, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "ripple" || sp.Type == "click")
            {
                float rOuter = sp.RadiusPx * (0.65f + 0.95f * progress);
                float rInner = Math.Max(5f, sp.RadiusPx * 0.32f);
                using (var glowPen = new Pen(glowColor, (sp.StrokeWidth + 5f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                using (var coreBrush = new SolidBrush(mainColor))
                {
                    g.DrawEllipse(glowPen, sp.P1.X - rOuter, sp.P1.Y - rOuter, rOuter * 2f, rOuter * 2f);
                    g.DrawEllipse(pen, sp.P1.X - rOuter, sp.P1.Y - rOuter, rOuter * 2f, rOuter * 2f);
                    g.FillEllipse(coreBrush, sp.P1.X - rInner * 0.5f, sp.P1.Y - rInner * 0.5f, rInner, rInner);
                    float cross = rInner + 6f * dpi;
                    g.DrawLine(pen, sp.P1.X - cross, sp.P1.Y, sp.P1.X - rInner * 0.6f, sp.P1.Y);
                    g.DrawLine(pen, sp.P1.X + rInner * 0.6f, sp.P1.Y, sp.P1.X + cross, sp.P1.Y);
                    g.DrawLine(pen, sp.P1.X, sp.P1.Y - cross, sp.P1.X, sp.P1.Y - rInner * 0.6f);
                    g.DrawLine(pen, sp.P1.X, sp.P1.Y + rInner * 0.6f, sp.P1.X, sp.P1.Y + cross);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X + rOuter + 6, sp.P1.Y - 12 * dpi, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "box" || sp.Type == "rect")
            {
                int x = Math.Min(sp.P1.X, sp.P2.X), y = Math.Min(sp.P1.Y, sp.P2.Y);
                int w = Math.Max(4, Math.Abs(sp.P2.X - sp.P1.X)), h = Math.Max(4, Math.Abs(sp.P2.Y - sp.P1.Y));
                if (sp.FillAlpha > 0)
                    using (var fill = new SolidBrush(Color.FromArgb((int)(sp.FillAlpha * fade), sp.Color.R, sp.Color.G, sp.Color.B))) g.FillRectangle(fill, x, y, w, h);
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi)) { g.DrawRectangle(glow, x, y, w, h); g.DrawRectangle(pen, x, y, w, h); }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, x, y - 24 * dpi, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "circle" || sp.Type == "ellipse")
            {
                int rx = Math.Max(4, sp.RxPx), ry = Math.Max(4, sp.RyPx);
                if (sp.FillAlpha > 0)
                    using (var fill = new SolidBrush(Color.FromArgb((int)(sp.FillAlpha * fade), sp.Color.R, sp.Color.G, sp.Color.B))) g.FillEllipse(fill, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2);
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi)) { g.DrawEllipse(glow, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2); g.DrawEllipse(pen, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2); }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X - rx, sp.P1.Y - ry - 24 * dpi, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "arrow" || sp.Type == "line" || sp.Type == "drag")
            {
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                using (var startBr = new SolidBrush(mainColor))
                {
                    g.DrawLine(glow, sp.P1, sp.P2);
                    g.DrawLine(pen, sp.P1, sp.P2);
                    float sr = Math.Max(4f, sp.StrokeWidth * 1.4f);
                    g.FillEllipse(startBr, sp.P1.X - sr, sp.P1.Y - sr, sr * 2f, sr * 2f);
                    if (sp.Type == "arrow" || sp.Type == "drag")
                    {
                        double angle = Math.Atan2(sp.P2.Y - sp.P1.Y, sp.P2.X - sp.P1.X);
                        double headLen = Math.Max(14.0, sp.StrokeWidth * 4.5) * dpi;
                        PointF tip = new PointF(sp.P2.X, sp.P2.Y);
                        PointF left = new PointF((float)(tip.X - headLen * Math.Cos(angle - 0.45)), (float)(tip.Y - headLen * Math.Sin(angle - 0.45)));
                        PointF right = new PointF((float)(tip.X - headLen * Math.Cos(angle + 0.45)), (float)(tip.Y - headLen * Math.Sin(angle + 0.45)));
                        g.FillPolygon(startBr, new[] { tip, left, right });
                    }
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, (sp.P1.X + sp.P2.X) / 2f, (sp.P1.Y + sp.P2.Y) / 2f - 22 * dpi, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "polyline" && sp.Points.Count >= 2)
            {
                Point[] pts = sp.Points.ToArray();
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round })
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round })
                {
                    g.DrawLines(glow, pts);
                    g.DrawLines(pen, pts);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, pts[0].X, pts[0].Y - 24 * dpi, sp.Label, mainColor, dpi);
                return;
            }
            if (sp.Type == "text" && !string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X, sp.P1.Y - 12 * dpi, sp.Label, mainColor, dpi);
        }

        private void DrawBadge(Graphics g, float x, float y, string text, Color accent, float dpi)
        {
            if (string.IsNullOrWhiteSpace(text)) return;
            using (var font = new Font("Microsoft YaHei UI", 11.5f * dpi, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                SizeF sz = g.MeasureString(text, font);
                float padX = 7f * dpi, padY = 3.5f * dpi;
                float rx = Math.Max(_monitorBounds.Left + 4, Math.Min(_monitorBounds.Right - sz.Width - padX * 2 - 4, x));
                float ry = Math.Max(_monitorBounds.Top + 4, Math.Min(_monitorBounds.Bottom - sz.Height - padY * 2 - 4, y));
                using (var bg = new SolidBrush(Color.FromArgb(Math.Min(230, (int)accent.A), 15, 23, 42)))
                using (var bd = new Pen(accent, 1.4f * dpi))
                using (var fg = new SolidBrush(Color.FromArgb(accent.A, 248, 250, 252)))
                {
                    g.FillRectangle(bg, rx, ry, sz.Width + padX * 2, sz.Height + padY * 2);
                    g.DrawRectangle(bd, rx, ry, sz.Width + padX * 2, sz.Height + padY * 2);
                    g.DrawString(text, font, fg, rx + padX, ry + padY);
                }
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (!_interactive) return;
            if (e.Button == MouseButtons.Right)
            {
                if (_shapes.Count > 0) { _shapes.RemoveAt(_shapes.Count - 1); RenderNow(); }
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            _activeStroke = new OverlayShapeSpec
            {
                Type = "polyline", Color = _penColor, StrokeWidth = _penWidth,
                CreatedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            };
            _activeStroke.Points.Add(Control.MousePosition);
            _shapes.Add(_activeStroke);
            _drawingStroke = true;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (!_interactive || !_drawingStroke || _activeStroke == null) return;
            Point scr = Control.MousePosition;
            Point last = _activeStroke.Points[_activeStroke.Points.Count - 1];
            int dx = scr.X - last.X, dy = scr.Y - last.Y;
            if (dx * dx + dy * dy < 9) return;
            _activeStroke.Points.Add(scr);
            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (nowMs - _lastInteractiveRenderMs >= 16) { _lastInteractiveRenderMs = nowMs; RenderNow(); }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (!_interactive || !_drawingStroke) return;
            _drawingStroke = false;
            Capture = false;
            if (_activeStroke != null && _activeStroke.Points.Count < 2) _shapes.Remove(_activeStroke);
            _activeStroke = null;

            var summaries = GetNormalizedSummaries(_monitorBounds);
            if (_autoExitOnRelease)
            {
                _interactive = false;
                Win32Interop.SetWindowClickThrough(Handle, true);
                Cursor = Cursors.Default;
                if (_onInteractiveChanged != null) _onInteractiveChanged(false);
            }
            RenderNow();

            if (_emit != null)
            {
                _emit(new Dictionary<string, object>
                {
                    { "event", "overlay_annotated" }, { "count", summaries.Count },
                    { "annotations", summaries }, { "interactive", _interactive },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (_interactive && e.KeyCode == Keys.Escape) ClearShapes();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_lastRenderedBitmap != null) { try { _lastRenderedBitmap.Dispose(); } catch { } _lastRenderedBitmap = null; }
                try { _animTimer.Stop(); _animTimer.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }
}
