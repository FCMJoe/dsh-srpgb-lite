using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;

namespace SrpgbNative
{
    internal sealed class PetButtonSpec
    {
        public string Id;
        public string Label;
        public string Style;
    }

    internal sealed class PetRenderState
    {
        public bool Visible;
        public string SpritePath;
        public string Tone;
        public string Badge;
        public string Title;
        public string Body;
        public string Detail;
        public string Sub;
        public bool ShowRms;
        public int RmsPct;
        public bool ForceExpand;
        public string PttKey = PttKeyMapper.DefaultPttKey;
        public bool CapturingPttKey;
        public List<PetButtonSpec> Buttons = new List<PetButtonSpec>();
        public List<PetButtonSpec> SecondaryButtons = new List<PetButtonSpec>();
    }

    internal sealed class DesktopPetHost : IDisposable
    {
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool, Rectangle> _onBounds;
        private readonly Thread _uiThread;
        private PetHudForm _form;
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private bool _disposed;

        public DesktopPetHost(Action<Dictionary<string, object>> emit, Action<bool, Rectangle> onBounds)
        {
            _emit = emit;
            _onBounds = onBounds;
            _uiThread = new Thread(() =>
            {
                Application.EnableVisualStyles();
                _form = new PetHudForm(_emit, _onBounds);
                var _ = _form.Handle;
                _ready.Set();
                Application.Run();
            });
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.IsBackground = true;
            _uiThread.Name = "SrpgbDesktopPetUI";
            _uiThread.Start();
            _ready.Wait(2500);
        }

        public bool IsCaptureExcludedByOs
        {
            get { return !_disposed && _form != null && !_form.IsDisposed && _form.CaptureExcludedByOs; }
        }

        public bool IsCollapsedState
        {
            get { return _disposed || _form == null || _form.IsDisposed || _form.IsCollapsed; }
        }

        public static bool IsCaptureExcluded(DesktopPetHost host)
        {
            return host != null && host.IsCaptureExcludedByOs;
        }

        public static bool IsCollapsed(DesktopPetHost host)
        {
            return host == null || host.IsCollapsedState;
        }

        public static bool BeginCaptureExclusion(DesktopPetHost host)
        {
            return host != null && host.BeginCaptureExclusion();
        }

        public static void EndCaptureExclusion(DesktopPetHost host)
        {
            if (host != null) host.EndCaptureExclusion();
        }

        public bool CloakWindowForCapture()
        {
            if (_disposed || _form == null || _form.IsDisposed) return false;
            if (Win32Interop.IsRecordVisible || _form.CaptureExcludedByOs) return false;
            bool hidden = false;
            try
            {
                if (_form.InvokeRequired)
                {
                    _form.Invoke((Action)(() => hidden = _form.CloakForCapture()));
                }
                else
                {
                    hidden = _form.CloakForCapture();
                }
            }
            catch { return false; }
            return hidden;
        }

        public bool BeginCaptureExclusion()
        {
            bool hidden = CloakWindowForCapture();
            if (hidden) Win32Interop.FlushDwmFrame();
            return hidden;
        }

        public void EndCaptureExclusion()
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try
            {
                if (_form.InvokeRequired)
                {
                    _form.Invoke((Action)(() => _form.UncloakAfterCapture()));
                }
                else
                {
                    _form.UncloakAfterCapture();
                }
            }
            catch { }
        }

        public void UpdateState(PetRenderState state)
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try { _form.BeginInvoke((Action)(() => _form.ApplyState(state))); } catch { }
        }

        public void RefreshPttState(string pttKey, bool capturing)
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try { _form.BeginInvoke((Action)(() => _form.ApplyPttState(pttKey, capturing))); } catch { }
        }

        public void HidePet()
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try { _form.BeginInvoke((Action)(() => _form.HideOverlay())); } catch { }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (_form != null && !_form.IsDisposed)
                {
                    _form.BeginInvoke((Action)(() =>
                    {
                        _form.HideOverlay();
                        _form.Close();
                        Application.ExitThread();
                    }));
                }
            }
            catch { }
        }
    }

    internal sealed partial class PetHudForm : Form
    {
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool, Rectangle> _onBounds;
        private readonly Dictionary<string, Bitmap> _spriteCache = new Dictionary<string, Bitmap>(StringComparer.OrdinalIgnoreCase);

        private PetRenderState _state = new PetRenderState();
        private bool _hasPosition = false;
        private volatile bool _collapsed = true;
        private bool _drawerOpen = false;
        private bool _dragging = false;
        private bool _dragMoved = false;
        private Point _dragStartScreen;
        private Point _dragStartForm;
        private string _hoverId = "";
        private volatile bool _captureExcludedByOs = false;
        private bool _cloakedForCapture = false;
        private bool _renderPendingAfterUncloak = false;
        private Bitmap _lastRenderedBitmap = null;
        private Point _lastRenderedLocation = Point.Empty;

        public bool CaptureExcludedByOs { get { return _captureExcludedByOs; } }
        public bool IsCollapsed { get { return _collapsed; } }

        private Rectangle _avatarHitRect = Rectangle.Empty;
        private Rectangle _badgeHitRect = Rectangle.Empty;
        private Rectangle _bubbleHitRect = Rectangle.Empty;
        private readonly List<KeyValuePair<string, Rectangle>> _hitButtons = new List<KeyValuePair<string, Rectangle>>();

        public PetHudForm(Action<Dictionary<string, object>> emit, Action<bool, Rectangle> onBounds)
        {
            _emit = emit;
            _onBounds = onBounds;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(124, 108);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            _captureExcludedByOs = Win32Interop.ExcludeFromScreenCapture(Handle);
        }

        public bool CloakForCapture()
        {
            if (_captureExcludedByOs || Win32Interop.IsRecordVisible) return false;
            if (!_state.Visible || !IsHandleCreated) return false;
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
            if (!_state.Visible || !IsHandleCreated)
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
                RenderLayered(ensureVisible: false);
            }
            else if (_lastRenderedBitmap != null)
            {
                Win32Interop.ApplyLayeredBitmap(Handle, _lastRenderedBitmap, _lastRenderedLocation);
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(MA_NOACTIVATE);
                return;
            }
            base.WndProc(ref m);
        }

        public void HideOverlay()
        {
            _state.Visible = false;
            _collapsed = true;
            _drawerOpen = false;
            _dragging = false;
            _cloakedForCapture = false;
            _renderPendingAfterUncloak = false;
            InputHooks.SetPttCaptureMode(false);
            if (Visible || (IsHandleCreated && Win32Interop.IsWindowVisible(Handle))) Hide();
            _onBounds(false, Rectangle.Empty);
        }

        public void ApplyState(PetRenderState next)
        {
            _state = next ?? new PetRenderState();
            _state.PttKey = PttKeyMapper.CurrentPttKey;
            _state.CapturingPttKey = PttKeyMapper.CapturingPttKey;
            if (_state.CapturingPttKey) _drawerOpen = true;
            RenderLayered(ensureVisible: true);
        }

        public void ApplyPttState(string pttKey, bool capturing)
        {
            _state.PttKey = string.IsNullOrWhiteSpace(pttKey) ? PttKeyMapper.DefaultPttKey : pttKey;
            _state.CapturingPttKey = capturing;
            if (capturing)
            {
                _drawerOpen = true;
            }
            if (_state.Visible && Visible)
            {
                RenderLayered(ensureVisible: false);
            }
        }

        private void ClampToWorkingArea()
        {
            var center = new Point(Left + Width / 2, Top + Height / 2);
            var wa = Screen.FromPoint(center).WorkingArea;
            int nx = Math.Max(wa.Left + 4, Math.Min(wa.Right - Width - 4, Left));
            int ny = Math.Max(wa.Top + 4, Math.Min(wa.Bottom - Height - 4, Top));
            Location = new Point(nx, ny);
        }

        private string HitTestButton(Point pt)
        {
            for (int i = _hitButtons.Count - 1; i >= 0; i--)
            {
                if (_hitButtons[i].Value.Contains(pt)) return _hitButtons[i].Key;
            }
            return "";
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (_dragging)
            {
                var cur = Control.MousePosition;
                int dx = cur.X - _dragStartScreen.X;
                int dy = cur.Y - _dragStartScreen.Y;
                if (Math.Abs(dx) > 4 || Math.Abs(dy) > 4) _dragMoved = true;
                if (_dragMoved)
                {
                    Location = new Point(_dragStartForm.X + dx, _dragStartForm.Y + dy);
                    ClampToWorkingArea();
                    _lastRenderedLocation = Location;
                    _onBounds(true, new Rectangle(Location, Size));
                }
                return;
            }
            string hit = HitTestButton(e.Location);
            bool inDragArea = _avatarHitRect.Contains(e.Location) || _badgeHitRect.Contains(e.Location) || _bubbleHitRect.Contains(e.Location);
            Cursor = !string.IsNullOrEmpty(hit)
                ? Cursors.Hand
                : (inDragArea ? Cursors.SizeAll : Cursors.Default);
            if (hit != _hoverId)
            {
                _hoverId = hit;
                RenderLayered(ensureVisible: false);
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Right)
            {
                if (!PttKeyMapper.CapturingPttKey)
                {
                    _collapsed = !_collapsed;
                    if (_collapsed) _drawerOpen = false;
                    RenderLayered(ensureVisible: false);
                }
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            string hit = HitTestButton(e.Location);
            if (!string.IsNullOrEmpty(hit))
            {
                if (hit == "_collapse")
                {
                    if (PttKeyMapper.CapturingPttKey) InputHooks.SetPttCaptureMode(false);
                    _collapsed = true;
                    _drawerOpen = false;
                    RenderLayered(ensureVisible: false);
                    return;
                }
                if (hit == "_toggle_drawer")
                {
                    _drawerOpen = !_drawerOpen;
                    if (!_drawerOpen && PttKeyMapper.CapturingPttKey)
                    {
                        InputHooks.SetPttCaptureMode(false);
                    }
                    RenderLayered(ensureVisible: false);
                    return;
                }
                if (hit == "_capture_ptt_key")
                {
                    bool nextCapturing = !PttKeyMapper.CapturingPttKey;
                    InputHooks.SetPttCaptureMode(nextCapturing);
                    _state.CapturingPttKey = PttKeyMapper.CapturingPttKey;
                    _state.PttKey = PttKeyMapper.CurrentPttKey;
                    RenderLayered(ensureVisible: false);
                    return;
                }
                _emit(new Dictionary<string, object>
                {
                    { "event", "pet_action" },
                    { "action", hit },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
                return;
            }

            if (_avatarHitRect.Contains(e.Location) || _badgeHitRect.Contains(e.Location) || _bubbleHitRect.Contains(e.Location))
            {
                _dragging = true;
                _dragMoved = false;
                _dragStartScreen = Control.MousePosition;
                _dragStartForm = Location;
                Capture = true;
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (_dragging)
            {
                _dragging = false;
                Capture = false;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_lastRenderedBitmap != null) { try { _lastRenderedBitmap.Dispose(); } catch { } _lastRenderedBitmap = null; }
                foreach (var b in _spriteCache.Values) { try { b.Dispose(); } catch { } }
                _spriteCache.Clear();
            }
            base.Dispose(disposing);
        }
    }
}
