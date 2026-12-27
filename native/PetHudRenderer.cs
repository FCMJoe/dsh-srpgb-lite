using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace SrpgbNative
{
    internal sealed partial class PetHudForm
    {
        internal static string SanitizeHudText(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            var sb = new StringBuilder(text.Length);
            bool prevSpace = false;
            bool lineStart = true;

            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r') continue;
                if (c == '\n')
                {
                    while (sb.Length > 0 && sb[sb.Length - 1] == ' ') sb.Length--;
                    sb.Append('\n');
                    prevSpace = false;
                    lineStart = true;
                    continue;
                }
                if (char.IsSurrogate(c)) continue;
                if ((c >= 0xFE00 && c <= 0xFE0F) || c == 0x200D || c == 0x20E3 || c == 0xFFFD) continue;
                if (c == 0x2713)
                {
                    c = '\u221A';
                }
                else if (c == 0x25B6)
                {
                    continue;
                }
                else if ((c >= 0x2300 && c <= 0x23FF) || (c >= 0x2600 && c <= 0x27BF))
                {
                    continue;
                }

                if (c == ' ' || c == '\t')
                {
                    if (lineStart || prevSpace) continue;
                    sb.Append(' ');
                    prevSpace = true;
                    continue;
                }

                sb.Append(c);
                prevSpace = false;
                lineStart = false;
            }

            while (sb.Length > 0 && sb[sb.Length - 1] == ' ') sb.Length--;
            return sb.ToString();
        }
        private float GetDpiScale()
        {
            try { using (var g = Graphics.FromHwnd(IntPtr.Zero)) return Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96.0f)); }
            catch { return 1.0f; }
        }

        private Bitmap LoadSprite(string path)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return null;
            string cacheKey = path;
            try { cacheKey = path + "|" + File.GetLastWriteTimeUtc(path).Ticks.ToString(); } catch { }
            Bitmap cached;
            if (_spriteCache.TryGetValue(cacheKey, out cached)) return cached;
            try
            {
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var img = Image.FromStream(fs))
                {
                    var copy = new Bitmap(img.Width, img.Height, PixelFormat.Format32bppPArgb);
                    using (var g = Graphics.FromImage(copy)) g.DrawImage(img, 0, 0, img.Width, img.Height);
                    _spriteCache[cacheKey] = copy;
                    return copy;
                }
            }
            catch { return null; }
        }

        private static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            float d = radius * 2f;
            var path = new GraphicsPath();
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private static Color ToneAccent(string tone)
        {
            switch (tone)
            {
                case "speak": return Color.FromArgb(255, 239, 68, 68);
                case "run": return Color.FromArgb(255, 16, 185, 129);
                case "warn": return Color.FromArgb(255, 245, 158, 11);
                default: return Color.FromArgb(255, 56, 189, 248);
            }
        }

        private PetButtonSpec BuildPttKeybindPill()
        {
            bool capturing = PttKeyMapper.CapturingPttKey;
            string curKey = PttKeyMapper.CurrentPttKey;
            if (capturing)
            {
                string preview = PttKeyMapper.CapturePreview;
                return new PetButtonSpec
                {
                    Id = "_capture_ptt_key",
                    Label = string.IsNullOrEmpty(preview) ? "● 请按新键/组合键... (Esc取消)" : preview,
                    Style = "red"
                };
            }
            return new PetButtonSpec
            {
                Id = "_capture_ptt_key",
                Label = "按住说话键: " + curKey + " [点击改键]",
                Style = "default"
            };
        }

        private void RenderLayered(bool ensureVisible)
        {
            if (_cloakedForCapture)
            {
                _renderPendingAfterUncloak = true;
                return;
            }
            float s = GetDpiScale();
            int pad = (int)Math.Round(10 * s);
            int avatarSize = (int)Math.Round(88 * s);
            int bubbleW = (int)Math.Round(332 * s);
            int tailH = (int)Math.Round(10 * s);
            int gap = (int)Math.Round(6 * s);

            bool capturing = PttKeyMapper.CapturingPttKey;
            bool showBubble = !_collapsed || _state.ForceExpand || capturing;
            bool showDrawer = _drawerOpen || capturing;

            string safeTitle = SanitizeHudText(_state.Title);
            string safeBody = SanitizeHudText(_state.Body);
            string safeDetail = SanitizeHudText(_state.Detail);
            string safeSub = SanitizeHudText(_state.Sub);
            string safeBadge = SanitizeHudText(_state.Badge);

            var fTitle = new Font("Microsoft YaHei UI", 13.5f * s, FontStyle.Bold, GraphicsUnit.Pixel);
            var fBody = new Font("Microsoft YaHei UI", 12.5f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            var fDetail = new Font("Microsoft YaHei UI", 11.5f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            var fSub = new Font("Microsoft YaHei UI", 11.0f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            var fBtn = new Font("Microsoft YaHei UI", 11.5f * s, FontStyle.Bold, GraphicsUnit.Pixel);
            var fBadge = new Font("Microsoft YaHei UI", 10.0f * s, FontStyle.Bold, GraphicsUnit.Pixel);

            try
            {
                int bubbleH = 0;
                int bPadX = (int)Math.Round(14 * s);
                int bPadY = (int)Math.Round(11 * s);
                int textW = bubbleW - bPadX * 2;
                int bodyH = 0, detailH = 0, subH = 0;
                int headerH = (int)Math.Round(22 * s);
                int rmsH = _state.ShowRms ? (int)Math.Round(14 * s) : 0;
                int btnRowH = (_state.Buttons != null && _state.Buttons.Count > 0) ? (int)Math.Round(32 * s) : 0;
                bool hasSecondary = showDrawer && _state.SecondaryButtons != null && _state.SecondaryButtons.Count > 0;
                int secRowH = hasSecondary ? (int)Math.Round(29 * s) : 0;
                int pttRowH = showDrawer ? (int)Math.Round(29 * s) : 0;

                if (showBubble)
                {
                    using (var measureBmp = new Bitmap(16, 16))
                    using (var mg = Graphics.FromImage(measureBmp))
                    {
                        mg.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                        if (!string.IsNullOrEmpty(safeBody))
                            bodyH = (int)Math.Ceiling(mg.MeasureString(safeBody, fBody, textW).Height) + (int)Math.Round(4 * s);
                        if (!string.IsNullOrEmpty(safeDetail))
                            detailH = (int)Math.Ceiling(mg.MeasureString(safeDetail, fDetail, textW - (int)Math.Round(14 * s)).Height) + (int)Math.Round(14 * s);
                        if (!string.IsNullOrEmpty(safeSub))
                            subH = (int)Math.Ceiling(mg.MeasureString(safeSub, fSub, textW).Height) + (int)Math.Round(5 * s);
                    }
                    bubbleH = bPadY * 2 + headerH + bodyH + detailH + subH + rmsH + btnRowH + secRowH + pttRowH + (int)Math.Round(4 * s);
                }

                int totalW = (showBubble ? bubbleW : avatarSize + (int)Math.Round(16 * s)) + pad * 2;
                int totalH = (showBubble ? bubbleH + tailH + gap : 0) + avatarSize + pad * 2;

                Point prevBottomRight = new Point(Left + Width, Top + Height);
                Size = new Size(totalW, totalH);

                if (!_hasPosition)
                {
                    var wa = Screen.PrimaryScreen.WorkingArea;
                    Location = new Point(wa.Right - totalW - (int)Math.Round(18 * s), wa.Bottom - totalH - (int)Math.Round(18 * s));
                    _hasPosition = true;
                }
                else
                {
                    Location = new Point(prevBottomRight.X - totalW, prevBottomRight.Y - totalH);
                }
                ClampToWorkingArea();

                _hitButtons.Clear();
                _badgeHitRect = Rectangle.Empty;
                _bubbleHitRect = Rectangle.Empty;

                using (var bmp = new Bitmap(totalW, totalH, PixelFormat.Format32bppPArgb))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(Color.Transparent);

                    Color accent = ToneAccent(_state.Tone);

                    if (showBubble)
                    {
                        DrawSpeechBubble(g, pad, bubbleW, bubbleH, tailH, avatarSize, bPadX, bPadY, textW,
                            headerH, bodyH, detailH, subH, rmsH, btnRowH, secRowH, pttRowH,
                            safeTitle, safeBody, safeDetail, safeSub,
                            accent, s, fTitle, fBody, fDetail, fSub, fBtn);
                    }

                    DrawAvatarAndBadge(g, totalW, totalH, pad, avatarSize, safeBadge, accent, s, fBadge);

                    if (ensureVisible && (!Visible || !Win32Interop.IsWindowVisible(Handle)))
                    {
                        if (!Visible) Show();
                        else Win32Interop.SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, Win32Interop.SWP_SHOWWINDOW | Win32Interop.SWP_NOMOVE | Win32Interop.SWP_NOSIZE | Win32Interop.SWP_NOZORDER | Win32Interop.SWP_NOACTIVATE);
                        if (!_captureExcludedByOs && !Win32Interop.IsRecordVisible)
                        {
                            _captureExcludedByOs = Win32Interop.ExcludeFromScreenCapture(Handle);
                        }
                    }
                    Win32Interop.ApplyLayeredBitmap(Handle, bmp, Location);
                    if (_lastRenderedBitmap != null) { try { _lastRenderedBitmap.Dispose(); } catch { } }
                    _lastRenderedBitmap = (Bitmap)bmp.Clone();
                    _lastRenderedLocation = Location;
                    _onBounds(true, new Rectangle(Location, Size));
                }
            }
            finally
            {
                fTitle.Dispose();
                fBody.Dispose();
                fDetail.Dispose();
                fSub.Dispose();
                fBtn.Dispose();
                fBadge.Dispose();
            }
        }

        private void DrawSpeechBubble(
            Graphics g, int pad, int bubbleW, int bubbleH, int tailH, int avatarSize, int bPadX, int bPadY, int textW,
            int headerH, int bodyH, int detailH, int subH, int rmsH, int btnRowH, int secRowH, int pttRowH,
            string safeTitle, string safeBody, string safeDetail, string safeSub,
            Color accent, float s, Font fTitle, Font fBody, Font fDetail, Font fSub, Font fBtn)
        {
            var bRect = new RectangleF(pad, pad, bubbleW, bubbleH);
            _bubbleHitRect = Rectangle.Round(bRect);
            float rad = 16f * s;

            using (var shPath = RoundedRect(new RectangleF(bRect.X, bRect.Y + 3f * s, bRect.Width, bRect.Height), rad))
            using (var shBrush = new SolidBrush(Color.FromArgb(95, 2, 6, 23)))
                g.FillPath(shBrush, shPath);

            using (var bPath = RoundedRect(bRect, rad))
            using (var bgBrush = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
            using (var borderPen = new Pen(Color.FromArgb(215, accent), Math.Max(1.5f, 1.7f * s)))
            {
                g.FillPath(bgBrush, bPath);
                g.DrawPath(borderPen, bPath);
            }

            float tailCenterX = bRect.Right - avatarSize * 0.55f;
            PointF[] tailPts = {
                new PointF(tailCenterX - 9f * s, bRect.Bottom - 1f),
                new PointF(tailCenterX + 9f * s, bRect.Bottom - 1f),
                new PointF(tailCenterX + 2f * s, bRect.Bottom + tailH)
            };
            using (var tBrush = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
            using (var tPen = new Pen(Color.FromArgb(215, accent), Math.Max(1.5f, 1.6f * s)))
            {
                g.FillPolygon(tBrush, tailPts);
                g.DrawLine(tPen, tailPts[0], tailPts[2]);
                g.DrawLine(tPen, tailPts[1], tailPts[2]);
            }

            int y = pad + bPadY;
            int x = pad + bPadX;

            int iconSz = (int)Math.Round(20 * s);
            int iconGap = (int)Math.Round(4 * s);
            int rx = pad + bubbleW - bPadX - iconSz;
            DrawMiniIcon(g, "dismiss", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), accent, s);
            rx -= (iconSz + iconGap);
            DrawMiniIcon(g, "_toggle_drawer", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), accent, s);
            rx -= (iconSz + iconGap);
            if (!_state.ForceExpand)
            {
                DrawMiniIcon(g, "_collapse", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), accent, s);
            }

            float dotCenterX = x + 5.5f * s;
            float dotCenterY = y + headerH * 0.44f;
            float haloR = 5.5f * s;
            float coreR = 3.2f * s;
            using (var haloBrush = new SolidBrush(Color.FromArgb(68, accent)))
            using (var coreBrush = new SolidBrush(accent))
            {
                g.FillEllipse(haloBrush, dotCenterX - haloR, dotCenterY - haloR, haloR * 2f, haloR * 2f);
                g.FillEllipse(coreBrush, dotCenterX - coreR, dotCenterY - coreR, coreR * 2f, coreR * 2f);
            }
            float titleX = x + 15f * s;
            float titleW = Math.Max(20f * s, rx - titleX - 6f * s);
            using (var titleBrush = new SolidBrush(accent))
                g.DrawString(safeTitle, fTitle, titleBrush, new RectangleF(titleX, y, titleW, headerH));
            y += headerH;

            if (bodyH > 0)
            {
                using (var bodyBrush = new SolidBrush(Color.FromArgb(250, 248, 250, 252)))
                    g.DrawString(safeBody, fBody, bodyBrush, new RectangleF(x, y, textW, bodyH));
                y += bodyH;
            }

            if (detailH > 0)
            {
                var dBox = new RectangleF(x, y + 1 * s, textW, detailH - 4 * s);
                using (var dPath = RoundedRect(dBox, 7f * s))
                using (var dBg = new SolidBrush(Color.FromArgb(235, 30, 41, 59)))
                using (var dBrush = new SolidBrush(Color.FromArgb(255, 56, 189, 248)))
                {
                    g.FillPath(dBg, dPath);
                    g.DrawString(safeDetail, fDetail, dBrush, new RectangleF(dBox.X + 7 * s, dBox.Y + 4 * s, dBox.Width - 14 * s, dBox.Height - 6 * s));
                }
                y += detailH;
            }

            if (subH > 0)
            {
                using (var subBrush = new SolidBrush(Color.FromArgb(220, 148, 163, 184)))
                    g.DrawString(safeSub, fSub, subBrush, new RectangleF(x, y, textW, subH));
                y += subH;
            }

            if (rmsH > 0)
            {
                var track = new RectangleF(x, y + 3 * s, textW, 5f * s);
                using (var tp = RoundedRect(track, 2.5f * s))
                using (var tb = new SolidBrush(Color.FromArgb(200, 30, 41, 59))) g.FillPath(tb, tp);
                float fillW = Math.Max(4f * s, track.Width * (_state.RmsPct / 100f));
                var fill = new RectangleF(track.X, track.Y, Math.Min(track.Width, fillW), track.Height);
                using (var fp = RoundedRect(fill, 2.5f * s))
                using (var fb = new SolidBrush(accent)) g.FillPath(fb, fp);
                y += rmsH;
            }

            if (btnRowH > 0)
            {
                int count = _state.Buttons.Count;
                int bgap = (int)Math.Round(5 * s);
                int bw = (textW - bgap * (count - 1)) / count;
                int bh = (int)Math.Round(26 * s);
                int bx = x, by = y + (int)Math.Round(3 * s);
                for (int i = 0; i < count; i++)
                {
                    int wThis = (i == count - 1) ? (x + textW - bx) : bw;
                    DrawPillButton(g, _state.Buttons[i], new Rectangle(bx, by, wThis, bh), fBtn, s);
                    bx += wThis + bgap;
                }
                y += btnRowH;
            }

            if (secRowH > 0)
            {
                int count = _state.SecondaryButtons.Count;
                int bgap = (int)Math.Round(6 * s);
                int bw = (textW - bgap * (count - 1)) / count;
                int bh = (int)Math.Round(24 * s);
                int bx = x, by = y + (int)Math.Round(2 * s);
                for (int i = 0; i < count; i++)
                {
                    int wThis = (i == count - 1) ? (x + textW - bx) : bw;
                    DrawPillButton(g, _state.SecondaryButtons[i], new Rectangle(bx, by, wThis, bh), fSub, s);
                    bx += wThis + bgap;
                }
                y += secRowH;
            }

            if (pttRowH > 0)
            {
                int bh = (int)Math.Round(24 * s);
                int by = y + (int)Math.Round(2 * s);
                var pttPill = BuildPttKeybindPill();
                DrawPillButton(g, pttPill, new Rectangle(x, by, textW, bh), PttKeyMapper.CapturingPttKey ? fBtn : fSub, s);
            }
        }

        private void DrawAvatarAndBadge(Graphics g, int totalW, int totalH, int pad, int avatarSize, string safeBadge, Color accent, float s, Font fBadge)
        {
            int avX = totalW - pad - avatarSize - (int)Math.Round(4 * s);
            int avY = totalH - pad - avatarSize;
            _avatarHitRect = new Rectangle(avX, avY, avatarSize, avatarSize);

            var ringRect = new RectangleF(avX + 3 * s, avY + 3 * s, avatarSize - 6 * s, avatarSize - 6 * s);
            using (var glowBrush = new SolidBrush(Color.FromArgb(42, accent)))
            using (var ringPen = new Pen(Color.FromArgb(195, accent), Math.Max(2f, 2.2f * s)))
            {
                g.FillEllipse(glowBrush, ringRect);
                g.DrawEllipse(ringPen, ringRect);
            }

            var sprite = LoadSprite(_state.SpritePath);
            if (sprite != null) g.DrawImage(sprite, _avatarHitRect);
            else using (var fallbackBrush = new SolidBrush(accent)) g.FillEllipse(fallbackBrush, ringRect);

            if (!string.IsNullOrEmpty(safeBadge))
            {
                var bSz = g.MeasureString(safeBadge, fBadge);
                int bw = Math.Max((int)Math.Round(26 * s), (int)Math.Ceiling(bSz.Width) + (int)Math.Round(10 * s));
                int bh = (int)Math.Round(17 * s);
                var badgeRect = new RectangleF(avX + avatarSize - bw + 2 * s, avY - 1 * s, bw, bh);
                _badgeHitRect = Rectangle.Ceiling(badgeRect);
                Color badgeFg = string.Equals(_state.Tone, "warn", StringComparison.Ordinal)
                    ? Color.FromArgb(255, 15, 23, 42)
                    : Color.White;
                using (var bp = RoundedRect(badgeRect, bh / 2f))
                using (var bb = new SolidBrush(accent))
                using (var tb = new SolidBrush(badgeFg))
                using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                {
                    g.FillPath(bb, bp);
                    g.DrawString(safeBadge, fBadge, tb, badgeRect, sf);
                }
            }
        }

        private void DrawMiniIcon(Graphics g, string id, Rectangle r, Color accent, float s)
        {
            _hitButtons.Add(new KeyValuePair<string, Rectangle>(id, r));
            bool hov = _hoverId == id;
            bool drawerActive = (id == "_toggle_drawer") && (_drawerOpen || PttKeyMapper.CapturingPttKey);
            if (hov || drawerActive)
            {
                Color bgColor = hov
                    ? Color.FromArgb(90, 148, 163, 184)
                    : Color.FromArgb(55, accent);
                using (var bg = new SolidBrush(bgColor)) g.FillEllipse(bg, r);
            }
            Color fg = hov ? Color.White : (drawerActive ? accent : Color.FromArgb(215, 148, 163, 184));
            float cx = r.X + r.Width / 2f;
            float cy = r.Y + r.Height / 2f;
            float stroke = Math.Max(1.4f, 1.5f * s);
            using (var pen = new Pen(fg, stroke) { StartCap = LineCap.Round, EndCap = LineCap.Round })
            {
                if (id == "dismiss")
                {
                    float d = 3.8f * s;
                    g.DrawLine(pen, cx - d, cy - d, cx + d, cy + d);
                    g.DrawLine(pen, cx + d, cy - d, cx - d, cy + d);
                }
                else if (id == "_collapse")
                {
                    float d = 4.4f * s;
                    g.DrawLine(pen, cx - d, cy, cx + d, cy);
                }
                else if (id == "_toggle_drawer")
                {
                    float rInner = 2.4f * s;
                    float rRing = 4.2f * s;
                    float rTooth = 6.0f * s;
                    g.DrawEllipse(pen, cx - rRing, cy - rRing, rRing * 2f, rRing * 2f);
                    for (int i = 0; i < 8; i++)
                    {
                        double rad = i * Math.PI / 4.0;
                        float cos = (float)Math.Cos(rad);
                        float sin = (float)Math.Sin(rad);
                        g.DrawLine(pen, cx + cos * rRing, cy + sin * rRing, cx + cos * rTooth, cy + sin * rTooth);
                    }
                    using (var centerBrush = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
                        g.FillEllipse(centerBrush, cx - rInner, cy - rInner, rInner * 2f, rInner * 2f);
                }
            }
        }

        private void DrawPillButton(Graphics g, PetButtonSpec btn, Rectangle r, Font font, float s)
        {
            _hitButtons.Add(new KeyValuePair<string, Rectangle>(btn.Id, r));
            bool hov = _hoverId == btn.Id;
            Color bg, fg;
            switch (btn.Style)
            {
                case "green":
                    bg = hov ? Color.FromArgb(255, 5, 150, 105) : Color.FromArgb(255, 16, 185, 129);
                    fg = Color.White;
                    break;
                case "red":
                    bg = hov ? Color.FromArgb(255, 220, 38, 38) : Color.FromArgb(255, 239, 68, 68);
                    fg = Color.White;
                    break;
                case "primary":
                    bg = hov ? Color.FromArgb(255, 3, 105, 161) : Color.FromArgb(255, 2, 132, 199);
                    fg = Color.White;
                    break;
                case "amber":
                    bg = hov ? Color.FromArgb(255, 217, 119, 6) : Color.FromArgb(255, 245, 158, 11);
                    fg = Color.FromArgb(255, 15, 23, 42);
                    break;
                default:
                    bg = hov ? Color.FromArgb(255, 51, 65, 85) : Color.FromArgb(240, 30, 41, 59);
                    fg = Color.FromArgb(255, 226, 232, 240);
                    break;
            }
            string safeLabel = SanitizeHudText(btn.Label);
            using (var path = RoundedRect(r, r.Height / 2f))
            using (var fill = new SolidBrush(bg))
            using (var border = new Pen(Color.FromArgb(80, 255, 255, 255), 1f))
            using (var textBrush = new SolidBrush(fg))
            using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
            {
                g.FillPath(fill, path);
                g.DrawPath(border, path);
                g.DrawString(safeLabel, font, textBrush, r, sf);
            }
        }
    }
}
