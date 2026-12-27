using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;

namespace SrpgbNative
{
    internal static class ScreenImaging
    {
        private static ImageCodecInfo _jpegCodec;
        private static byte[] _lastGray = null;
        private static int _lastGrayW = 0;
        private static int _lastGrayH = 0;

        internal static ulong LastDHash = 0;
        internal static bool HasLastDHash = false;
        internal static ulong LastBoardDHash = 0;
        internal static ulong LastUi2dDHash = 0;
        internal static bool HasLastPartitionHash = false;

        internal static IntPtr LastCaptureFgHwnd = IntPtr.Zero;
        internal static bool HasLastCaptureFgHash = false;
        internal static Rectangle LastCaptureFgPhysRect = Rectangle.Empty;
        internal static ulong LastCaptureFgDHash = 0;

        internal static void Init()
        {
            foreach (var c in ImageCodecInfo.GetImageEncoders())
            {
                if (c.MimeType == "image/jpeg") { _jpegCodec = c; break; }
            }
        }

        internal static ulong ComputeDHash(Bitmap bmp)
        {
            using (var small = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, 0, 0, 9, 8);
                }
                ulong hash = 0;
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = small.GetPixel(x, y);
                        Color c2 = small.GetPixel(x + 1, y);
                        int l1 = c1.R * 299 + c1.G * 587 + c1.B * 114;
                        int l2 = c2.R * 299 + c2.G * 587 + c2.B * 114;
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
                return hash;
            }
        }

        internal static ulong ComputeRegionDHash(Bitmap source, Rectangle region)
        {
            if (source == null) return 0;
            Rectangle safe = Rectangle.Intersect(new Rectangle(0, 0, source.Width, source.Height), region);
            if (safe.Width <= 0 || safe.Height <= 0) return 0;
            using (var small = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(source, new Rectangle(0, 0, 9, 8), safe, GraphicsUnit.Pixel);
                }
                ulong hash = 0;
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = small.GetPixel(x, y);
                        Color c2 = small.GetPixel(x + 1, y);
                        int l1 = c1.R * 299 + c1.G * 587 + c1.B * 114;
                        int l2 = c2.R * 299 + c2.G * 587 + c2.B * 114;
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
                return hash;
            }
        }

        internal static bool RectsClose(Rectangle a, Rectangle b, int tolerance)
        {
            return Math.Abs(a.Left - b.Left) <= tolerance &&
                   Math.Abs(a.Top - b.Top) <= tolerance &&
                   Math.Abs(a.Right - b.Right) <= tolerance &&
                   Math.Abs(a.Bottom - b.Bottom) <= tolerance;
        }

        internal static void RememberCaptureForegroundSignature(Rectangle monitorBounds, Bitmap resized, IntPtr fgHwnd)
        {
            HasLastCaptureFgHash = false;
            LastCaptureFgHwnd = IntPtr.Zero;
            LastCaptureFgPhysRect = Rectangle.Empty;
            LastCaptureFgDHash = 0;
            if (fgHwnd == IntPtr.Zero || resized == null) return;
            Rectangle raw = Win32Interop.GetVisibleWindowRect(fgHwnd);
            Rectangle phys = Rectangle.Intersect(monitorBounds, raw);
            if (phys.Width < 40 || phys.Height < 40) return;
            double sx = (double)resized.Width / Math.Max(1, monitorBounds.Width);
            double sy = (double)resized.Height / Math.Max(1, monitorBounds.Height);
            int rx = (int)Math.Floor((phys.Left - monitorBounds.Left) * sx);
            int ry = (int)Math.Floor((phys.Top - monitorBounds.Top) * sy);
            int rw = (int)Math.Ceiling(phys.Width * sx);
            int rh = (int)Math.Ceiling(phys.Height * sy);
            Rectangle dst = Rectangle.Intersect(new Rectangle(0, 0, resized.Width, resized.Height), new Rectangle(rx, ry, rw, rh));
            if (dst.Width < 8 || dst.Height < 8) return;
            LastCaptureFgHwnd = fgHwnd;
            LastCaptureFgPhysRect = phys;
            LastCaptureFgDHash = ComputeRegionDHash(resized, dst);
            HasLastCaptureFgHash = true;
        }

        internal static int HammingDistance(ulong a, ulong b)
        {
            ulong v = a ^ b;
            int c = 0;
            while (v != 0) { v &= (v - 1); c++; }
            return c;
        }

        internal static void ComputePixelDiff(Bitmap bmp, out int changedPixels, out int[] diffBox)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            int gw = Math.Max(1, w / 2);
            int gh = Math.Max(1, h / 2);
            byte[] gray = new byte[gw * gh];

            BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = data.Stride;
                byte[] raw = new byte[stride * h];
                Marshal.Copy(data.Scan0, raw, 0, raw.Length);
                int idx = 0;
                for (int gy = 0; gy < gh; gy++)
                {
                    int rowOff = (gy * 2) * stride;
                    for (int gx = 0; gx < gw; gx++)
                    {
                        int off = rowOff + (gx * 2) * 3;
                        gray[idx++] = (byte)((raw[off + 2] + (raw[off + 1] << 1) + raw[off]) >> 2);
                    }
                }
            }
            finally { bmp.UnlockBits(data); }

            changedPixels = 0;
            diffBox = null;
            if (_lastGray != null && _lastGrayW == gw && _lastGrayH == gh)
            {
                int minX = gw, minY = gh, maxX = -1, maxY = -1;
                for (int gy = 0; gy < gh; gy++)
                {
                    int row = gy * gw;
                    for (int gx = 0; gx < gw; gx++)
                    {
                        int d = gray[row + gx] - _lastGray[row + gx];
                        if (d < 0) d = -d;
                        if (d >= 22)
                        {
                            changedPixels++;
                            if (gx < minX) minX = gx;
                            if (gx > maxX) maxX = gx;
                            if (gy < minY) minY = gy;
                            if (gy > maxY) maxY = gy;
                        }
                    }
                }
                if (changedPixels > 0 && maxX >= minX && maxY >= minY)
                {
                    diffBox = new int[]
                    {
                        JsonRpcProtocol.ClampNorm(minX * 1000.0 / Math.Max(1, gw - 1)),
                        JsonRpcProtocol.ClampNorm(minY * 1000.0 / Math.Max(1, gh - 1)),
                        JsonRpcProtocol.ClampNorm(maxX * 1000.0 / Math.Max(1, gw - 1)),
                        JsonRpcProtocol.ClampNorm(maxY * 1000.0 / Math.Max(1, gh - 1))
                    };
                }
            }
            else changedPixels = gw * gh;

            _lastGray = gray;
            _lastGrayW = gw;
            _lastGrayH = gh;
        }

        internal static void DrawCoordinateGrid(Bitmap bmp)
        {
            int w = bmp.Width, h = bmp.Height;
            if (w < 320 || h < 200) return;
            using (var g = Graphics.FromImage(bmp))
            using (var gridPen = new Pen(Color.FromArgb(46, 56, 189, 248), 1f))
            using (var tickBg = new SolidBrush(Color.FromArgb(170, 15, 23, 42)))
            using (var tickFg = new SolidBrush(Color.FromArgb(235, 125, 211, 252)))
            using (var font = new Font("Consolas", 8.5f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
                for (int n = 100; n <= 900; n += 100)
                {
                    int px = (int)Math.Round((n / 1000.0) * Math.Max(1, w - 1));
                    int py = (int)Math.Round((n / 1000.0) * Math.Max(1, h - 1));
                    g.DrawLine(gridPen, px, 0, px, h - 1);
                    g.DrawLine(gridPen, 0, py, w - 1, py);
                    string lbl = n.ToString();
                    g.FillRectangle(tickBg, Math.Max(0, px - 10), 1, 21, 11);
                    g.DrawString(lbl, font, tickFg, Math.Max(0, px - 9), 2);
                    g.FillRectangle(tickBg, 1, Math.Max(0, py - 5), 21, 11);
                    g.DrawString(lbl, font, tickFg, 2, Math.Max(0, py - 4));
                }
            }
        }

        internal static void DrawSomBadges(Bitmap bmp, List<Dictionary<string, object>> elements)
        {
            if (elements == null || elements.Count == 0) return;
            int w = bmp.Width, h = bmp.Height;
            var placed = new List<Rectangle>(48);
            using (var g = Graphics.FromImage(bmp))
            using (var boxPen = new Pen(Color.FromArgb(92, 250, 204, 21), 1f))
            using (var modalBoxPen = new Pen(Color.FromArgb(225, 249, 115, 22), 2f))
            using (var badgeBg = new SolidBrush(Color.FromArgb(225, 15, 23, 42)))
            using (var modalBadgeBg = new SolidBrush(Color.FromArgb(235, 234, 88, 12)))
            using (var badgeBorder = new Pen(Color.FromArgb(230, 250, 204, 21), 1f))
            using (var badgeFg = new SolidBrush(Color.FromArgb(255, 254, 240, 138)))
            using (var modalBadgeFg = new SolidBrush(Color.White))
            using (var font = new Font("Consolas", 9.5f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
                int drawn = 0;
                foreach (var el in elements)
                {
                    if (drawn >= 36) break;
                    int id = JsonRpcProtocol.GetInt(el, "id", 0);
                    int nx = JsonRpcProtocol.GetInt(el, "x", -1);
                    int ny = JsonRpcProtocol.GetInt(el, "y", -1);
                    if (id <= 0 || nx < 0 || ny < 0) continue;
                    int nw = JsonRpcProtocol.GetInt(el, "w", 0);
                    int nh = JsonRpcProtocol.GetInt(el, "h", 0);
                    bool isModal = JsonRpcProtocol.GetBool(el, "modal", false);

                    int cx = (int)Math.Round((nx / 1000.0) * Math.Max(1, w - 1));
                    int cy = (int)Math.Round((ny / 1000.0) * Math.Max(1, h - 1));
                    int bw = Math.Max(10, (int)Math.Round((nw / 1000.0) * w));
                    int bh = Math.Max(10, (int)Math.Round((nh / 1000.0) * h));
                    int rx = Math.Max(0, Math.Min(w - 2, cx - bw / 2));
                    int ry = Math.Max(0, Math.Min(h - 2, cy - bh / 2));
                    int rw = Math.Min(w - 1 - rx, bw);
                    int rh = Math.Min(h - 1 - ry, bh);
                    if (rw > w * 0.72 && rh > h * 0.72) continue;

                    string tag = id.ToString();
                    int tw = tag.Length >= 2 ? 17 : 12, th = 12;
                    int bx = Math.Max(22, Math.Min(w - tw - 1, rx));
                    int by = Math.Max(13, Math.Min(h - th - 1, ry - th + 2));
                    var badgeRect = new Rectangle(bx, by, tw, th);
                    if (IntersectsAny(placed, badgeRect))
                    {
                        var altRect = new Rectangle(Math.Max(22, Math.Min(w - tw - 1, rx + rw - tw)), by, tw, th);
                        if (IntersectsAny(placed, altRect)) continue;
                        badgeRect = altRect;
                    }
                    placed.Add(badgeRect);
                    g.DrawRectangle(isModal ? modalBoxPen : boxPen, rx, ry, Math.Max(2, rw), Math.Max(2, rh));
                    g.FillRectangle(isModal ? modalBadgeBg : badgeBg, badgeRect);
                    g.DrawRectangle(badgeBorder, badgeRect);
                    g.DrawString(tag, font, isModal ? modalBadgeFg : badgeFg, badgeRect.X + 2, badgeRect.Y + 1);
                    drawn++;
                }
            }
        }

        private static bool IntersectsAny(List<Rectangle> list, Rectangle r)
        {
            for (int i = 0; i < list.Count; i++) if (list[i].IntersectsWith(r)) return true;
            return false;
        }

        internal static void DrawCursorCrosshair(Bitmap bmp, int normX, int normY)
        {
            int px = (int)Math.Round((normX / 1000.0) * Math.Max(1, bmp.Width - 1));
            int py = (int)Math.Round((normY / 1000.0) * Math.Max(1, bmp.Height - 1));
            using (var g = Graphics.FromImage(bmp))
            using (var whitePen = new Pen(Color.White, 3f))
            using (var redPen = new Pen(Color.FromArgb(240, 239, 68, 68), 1.6f))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.DrawEllipse(whitePen, px - 8, py - 8, 16, 16);
                g.DrawLine(whitePen, px - 13, py, px + 13, py);
                g.DrawLine(whitePen, px, py - 13, px, py + 13);
                g.DrawEllipse(redPen, px - 8, py - 8, 16, 16);
                g.DrawLine(redPen, px - 13, py, px + 13, py);
                g.DrawLine(redPen, px, py - 13, px, py + 13);
            }
        }

        internal static void StampZoomLoupe(Bitmap dst, Bitmap patch, int cursorNormX, int cursorNormY)
        {
            if (patch == null) return;
            int capW = patch.Width, capH = patch.Height;
            bool putLeft = (cursorNormX > 520 && cursorNormY < 340);
            int dstX = putLeft ? 10 : (dst.Width - capW - 10);
            using (var g = Graphics.FromImage(dst))
            using (var borderPen = new Pen(Color.FromArgb(255, 250, 204, 21), 3f))
            using (var cornerBrush = new SolidBrush(Color.FromArgb(255, 250, 204, 21)))
            {
                g.CompositingQuality = CompositingQuality.HighSpeed;
                g.DrawImage(patch, dstX, 10, capW, capH);
                g.DrawRectangle(borderPen, dstX, 10, capW, capH);
                g.FillRectangle(cornerBrush, dstX, 10, 12, 12);
            }
        }

        internal static byte[] EncodeJpeg(Bitmap bmp, long quality)
        {
            using (var ms = new MemoryStream())
            {
                if (_jpegCodec != null)
                {
                    using (var ep = new EncoderParameters(1))
                    {
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                        bmp.Save(ms, _jpegCodec, ep);
                    }
                }
                else bmp.Save(ms, ImageFormat.Jpeg);
                return ms.ToArray();
            }
        }
    }
}
