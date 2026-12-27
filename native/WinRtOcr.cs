using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;

namespace SrpgbNative
{
    internal static class WinRtBridge
    {
        private static readonly object OcrLock = new object();
        private static OcrEngine _ocrEngine;
        private static bool _ocrProbed = false;

        internal static T WaitWinRt<T>(Windows.Foundation.IAsyncOperation<T> op, int timeoutMs = 4000)
        {
            if (op.Status == Windows.Foundation.AsyncStatus.Completed) return op.GetResults();
            using (var ev = new ManualResetEventSlim(false))
            {
                op.Completed = (info, status) => { try { ev.Set(); } catch { } };
                if (op.Status != Windows.Foundation.AsyncStatus.Started) ev.Set();
                if (!ev.Wait(timeoutMs))
                {
                    try { op.Cancel(); } catch { }
                    throw new TimeoutException("WinRT async operation timed out");
                }
            }
            if (op.Status == Windows.Foundation.AsyncStatus.Error)
            {
                throw op.ErrorCode ?? new Exception("WinRT async operation error");
            }
            return op.GetResults();
        }

        private static OcrEngine EnsureOcrEngine()
        {
            lock (OcrLock)
            {
                if (_ocrProbed) return _ocrEngine;
                _ocrProbed = true;
                try
                {
                    _ocrEngine = OcrEngine.TryCreateFromLanguage(new Language("zh-Hans-CN"))
                              ?? OcrEngine.TryCreateFromLanguage(new Language("zh-CN"))
                              ?? OcrEngine.TryCreateFromUserProfileLanguages();
                }
                catch { _ocrEngine = null; }
                return _ocrEngine;
            }
        }

        internal static T RunOnMta<T>(Func<T> work, int timeoutMs = 6000)
        {
            if (Thread.CurrentThread.GetApartmentState() == ApartmentState.MTA)
            {
                return work();
            }
            var task = Task.Run(work);
            if (!task.Wait(timeoutMs))
            {
                throw new TimeoutException("WinRT MTA worker timed out");
            }
            return task.GetAwaiter().GetResult();
        }

        internal static bool IsOcrAvailable()
        {
            try { return RunOnMta(() => EnsureOcrEngine() != null, 3000); }
            catch { return false; }
        }

        internal static void ComputePartitionDHashes(Bitmap bmp, out ulong boardHash, out ulong ui2dHash)
        {
            boardHash = 0;
            ui2dHash = 0;
            if (bmp == null || bmp.Width < 2 || bmp.Height < 4) return;
            try
            {
                int w = bmp.Width;
                int h = bmp.Height;
                int yBoardTop = Math.Max(0, (int)Math.Round(h * 0.12));
                int yBoardBot = Math.Max(yBoardTop + 2, (int)Math.Round(h * 0.72));
                int yUiTop = Math.Min(h - 2, Math.Max(0, (int)Math.Round(h * 0.72)));
                boardHash = ComputeZoneDHash(bmp, 0, yBoardTop, w, Math.Max(2, yBoardBot - yBoardTop));
                ui2dHash = ComputeZoneDHash(bmp, 0, yUiTop, w, Math.Max(2, h - yUiTop));
            }
            catch { }
        }

        private static ulong ComputeZoneDHash(Bitmap src, int rx, int ry, int rw, int rh)
        {
            using (var thumb = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(thumb))
                {
                    g.InterpolationMode = InterpolationMode.Bilinear;
                    g.DrawImage(src, new Rectangle(0, 0, 9, 8), new Rectangle(rx, ry, rw, rh), GraphicsUnit.Pixel);
                }
                ulong hash = 0;
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = thumb.GetPixel(x, y);
                        Color c2 = thumb.GetPixel(x + 1, y);
                        int l1 = c1.R * 299 + c1.G * 587 + c1.B * 114;
                        int l2 = c2.R * 299 + c2.G * 587 + c2.B * 114;
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
                return hash;
            }
        }

        internal static List<Dictionary<string, object>> RunWin10Ocr(Bitmap bmp, out double elapsedMs)
        {
            var sw = Stopwatch.StartNew();
            var list = new List<Dictionary<string, object>>();
            elapsedMs = 0;
            var eng = EnsureOcrEngine();
            if (eng == null || bmp == null) return list;

            try
            {
                int w = Math.Max(1, bmp.Width);
                int h = Math.Max(1, bmp.Height);
                byte[] pngBytes;
                using (var ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    pngBytes = ms.ToArray();
                }

                list = RunOnMta(() =>
                {
                    var mtaList = new List<Dictionary<string, object>>();
                    using (var ras = new Windows.Storage.Streams.InMemoryRandomAccessStream())
                    {
                        using (var dw = new Windows.Storage.Streams.DataWriter(ras))
                        {
                            dw.WriteBytes(pngBytes);
                            WaitWinRt(dw.StoreAsync(), 2500);
                            dw.DetachStream();
                        }
                        ras.Seek(0);
                        var dec = WaitWinRt(BitmapDecoder.CreateAsync(ras), 2500);
                        using (var sbmp = WaitWinRt(dec.GetSoftwareBitmapAsync(), 2500))
                        {
                            var res = WaitWinRt(eng.RecognizeAsync(sbmp), 3500);
                            foreach (var line in res.Lines)
                            {
                                string rawText = (line.Text ?? "").Trim();
                                if (string.IsNullOrEmpty(rawText)) continue;
                                string compact = CompactCjkSpaces(rawText);
                                double minX = double.MaxValue, minY = double.MaxValue, maxX = 0, maxY = 0;
                                foreach (var word in line.Words)
                                {
                                    var r = word.BoundingRect;
                                    if (r.X < minX) minX = r.X;
                                    if (r.Y < minY) minY = r.Y;
                                    if (r.X + r.Width > maxX) maxX = r.X + r.Width;
                                    if (r.Y + r.Height > maxY) maxY = r.Y + r.Height;
                                }
                                if (minX == double.MaxValue) continue;
                                int x1 = Clamp1000((minX * 1000.0) / w);
                                int y1 = Clamp1000((minY * 1000.0) / h);
                                int x2 = Clamp1000((maxX * 1000.0) / w);
                                int y2 = Clamp1000((maxY * 1000.0) / h);
                                int cx = (x1 + x2) / 2;
                                int cy = (y1 + y2) / 2;
                                string zone = cy >= 740 ? "ui_2d" : (cy <= 140 ? "top_hud" : "board_3d");
                                mtaList.Add(new Dictionary<string, object>
                                {
                                    { "text", compact },
                                    { "x", cx },
                                    { "y", cy },
                                    { "box", new int[] { x1, y1, x2, y2 } },
                                    { "zone", zone }
                                });
                            }
                        }
                    }
                    return mtaList;
                }, 4500);
            }
            catch { }
            sw.Stop();
            elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1);
            return list;
        }

        private static int Clamp1000(double v)
        {
            int n = (int)Math.Round(v);
            return n < 0 ? 0 : (n > 1000 ? 1000 : n);
        }

        private static bool IsCjk(char c)
        {
            return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x3000 && c <= 0x303F) || (c >= 0xFF00 && c <= 0xFFEF);
        }

        private static string CompactCjkSpaces(string s)
        {
            if (string.IsNullOrEmpty(s) || s.IndexOf(' ') < 0) return s;
            var sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == ' ' && i > 0 && i + 1 < s.Length)
                {
                    char prev = sb.Length > 0 ? sb[sb.Length - 1] : s[i - 1];
                    char next = s[i + 1];
                    if ((IsCjk(prev) && IsCjk(next)) || (IsCjk(prev) && char.IsDigit(next)) || (char.IsDigit(prev) && IsCjk(next))) continue;
                }
                sb.Append(c);
            }
            return sb.ToString();
        }

        internal static Dictionary<string, object> HandleOcrCommand(Dictionary<string, object> req, Func<Bitmap> captureFallback)
        {
            string b64 = JsonRpcProtocol.GetString(req, "imageBase64", "");
            string sampleText = JsonRpcProtocol.GetString(req, "sampleText", "");
            Bitmap bmp = null;
            try
            {
                if (!string.IsNullOrEmpty(b64))
                {
                    byte[] bytes = Convert.FromBase64String(b64);
                    using (var ms = new MemoryStream(bytes))
                    using (var tmp = Image.FromStream(ms)) bmp = new Bitmap(tmp);
                }
                else if (!string.IsNullOrEmpty(sampleText))
                {
                    bmp = new Bitmap(480, 140, PixelFormat.Format24bppRgb);
                    using (var g = Graphics.FromImage(bmp))
                    using (var f = new Font("Microsoft YaHei UI", 26f, FontStyle.Bold, GraphicsUnit.Pixel))
                    {
                        g.Clear(Color.FromArgb(18, 24, 38));
                        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                        g.DrawString(sampleText, f, Brushes.White, 20f, 44f);
                    }
                }
                else if (captureFallback != null)
                {
                    var cloak = ScreenCapture.BeginCaptureCloak();
                    try
                    {
                        bmp = captureFallback();
                    }
                    finally
                    {
                        ScreenCapture.EndCaptureCloak(cloak);
                    }
                }

                if (bmp == null) return new Dictionary<string, object> { { "ok", false }, { "error", "no bitmap available for ocr" } };
                double msElapsed;
                var lines = RunWin10Ocr(bmp, out msElapsed);
                return new Dictionary<string, object>
                {
                    { "ok", true }, { "available", IsOcrAvailable() }, { "count", lines.Count },
                    { "ocrLines", lines }, { "ms", msElapsed }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
            }
            finally { if (bmp != null) bmp.Dispose(); }
        }
    }
}
