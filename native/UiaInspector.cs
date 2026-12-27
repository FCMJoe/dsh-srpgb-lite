using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace SrpgbNative
{
    internal sealed class UiaScanJob
    {
        private readonly object _lock = new object();
        private readonly Thread _thread;
        private readonly List<Dictionary<string, object>> _elements = new List<Dictionary<string, object>>();
        private readonly List<string> _dialogTexts = new List<string>();
        private string _focusName = "";
        private string _focusRole = "";
        private string _focusText = "";
        private bool _focusIsPassword = false;
        private double _uiaMs = 0;

        internal UiaScanJob(IntPtr targetHwnd, Rectangle targetBounds, int maxNodes, int budgetMs)
        {
            _thread = new Thread(() => Run(targetHwnd, targetBounds, maxNodes, budgetMs)) { IsBackground = true };
            _thread.Start();
        }

        private void Run(IntPtr targetHwnd, Rectangle targetBounds, int maxNodes, int budgetMs)
        {
            var swUia = Stopwatch.StartNew();
            AutomationElement focusedEl = null;
            try
            {
                focusedEl = AutomationElement.FocusedElement;
                if (focusedEl != null)
                {
                    try { _focusIsPassword = focusedEl.Current.IsPassword; } catch { }
                    TextInputHelper.LastCaptureFocusIsPassword = _focusIsPassword;
                    try { TextInputHelper.LastCaptureFocusHwnd = new IntPtr(focusedEl.Current.NativeWindowHandle); } catch { TextInputHelper.LastCaptureFocusHwnd = IntPtr.Zero; }
                    try { _focusName = JsonRpcProtocol.Truncate(focusedEl.Current.Name, 60); } catch { }
                    try { _focusRole = UiaInspector.ShortRole(focusedEl.Current.ControlType); } catch { }
                    if (!_focusIsPassword)
                    {
                        try
                        {
                            object pat;
                            if (focusedEl.TryGetCurrentPattern(ValuePattern.Pattern, out pat) && pat is ValuePattern)
                                _focusText = JsonRpcProtocol.Truncate(((ValuePattern)pat).Current.Value, 120);
                            else if (focusedEl.TryGetCurrentPattern(TextPattern.Pattern, out pat) && pat is TextPattern)
                                _focusText = JsonRpcProtocol.Truncate(((TextPattern)pat).DocumentRange.GetText(120), 120);
                        }
                        catch { }
                    }
                }
            }
            catch { }

            if (targetHwnd != IntPtr.Zero)
            {
                var localEls = new List<Dictionary<string, object>>();
                var localDialogs = new List<string>();
                var hwnds = UiaInspector.ResolveUiaTargetWindows(targetHwnd);
                Win32Interop.RECT fgRect;
                bool hasFgRect = Win32Interop.GetWindowRect(targetHwnd, out fgRect);

                Action publishSnapshot = () =>
                {
                    var snapEls = new List<Dictionary<string, object>>(localEls.Count);
                    for (int k = 0; k < localEls.Count; k++) snapEls.Add(new Dictionary<string, object>(localEls[k]));
                    snapEls.Sort((a, b) =>
                    {
                        int pa = JsonRpcProtocol.GetInt(a, "_prio", 2);
                        int pb = JsonRpcProtocol.GetInt(b, "_prio", 2);
                        if (pa != pb) return pa.CompareTo(pb);
                        int ya = JsonRpcProtocol.GetInt(a, "y", 0);
                        int yb = JsonRpcProtocol.GetInt(b, "y", 0);
                        if (Math.Abs(ya - yb) > 18) return ya.CompareTo(yb);
                        return JsonRpcProtocol.GetInt(a, "x", 0).CompareTo(JsonRpcProtocol.GetInt(b, "x", 0));
                    });
                    if (snapEls.Count > maxNodes) snapEls.RemoveRange(maxNodes, snapEls.Count - maxNodes);
                    for (int k = 0; k < snapEls.Count; k++) { snapEls[k].Remove("_prio"); snapEls[k]["id"] = k + 1; }
                    lock (_lock)
                    {
                        _elements.Clear();
                        _elements.AddRange(snapEls);
                        _dialogTexts.Clear();
                        _dialogTexts.AddRange(localDialogs);
                    }
                };

                for (int i = 0; i < hwnds.Count && swUia.ElapsedMilliseconds < budgetMs; i++)
                {
                    if (hwnds[i] == targetHwnd) continue;
                    try
                    {
                        bool isTinyPopup = UiaInspector.IsTinyNonCommonDialog(hwnds[i], targetBounds);
                        var rootEl = AutomationElement.FromHandle(hwnds[i]);
                        if (rootEl != null) UiaInspector.CollectUiaElementsFast(rootEl, targetBounds, hasFgRect, fgRect, localEls, localDialogs, maxNodes, swUia, budgetMs, true, isTinyPopup);
                    }
                    catch { }
                }
                if (localEls.Count > 0 || localDialogs.Count > 0) publishSnapshot();

                if (focusedEl != null && swUia.ElapsedMilliseconds < budgetMs)
                {
                    try
                    {
                        AutomationElement seed = focusedEl;
                        var walker = TreeWalker.ControlViewWalker;
                        for (int up = 0; up < 4; up++)
                        {
                            var parent = walker.GetParent(seed);
                            if (parent == null || parent == AutomationElement.RootElement) break;
                            seed = parent;
                            if (seed.Current.ControlType == ControlType.Window) break;
                        }
                        if (seed != null && seed != AutomationElement.RootElement)
                        {
                            UiaInspector.CollectUiaCachedBfs(seed, targetBounds, hasFgRect, fgRect, localEls, localDialogs, Math.Min(20, maxNodes), swUia, Math.Min(budgetMs, (int)swUia.ElapsedMilliseconds + 26), false, true);
                        }
                    }
                    catch { }
                }
                if (localEls.Count > 0 || localDialogs.Count > 0) publishSnapshot();

                if (swUia.ElapsedMilliseconds < budgetMs)
                {
                    try
                    {
                        bool isCommonDialog = string.Equals(Win32Interop.GetWindowClassNameFast(targetHwnd), "#32770", StringComparison.Ordinal);
                        bool isTinyNonFile = UiaInspector.IsTinyNonCommonDialog(targetHwnd, targetBounds);
                        var rootEl = AutomationElement.FromHandle(targetHwnd);
                        if (rootEl != null) UiaInspector.CollectUiaElementsFast(rootEl, targetBounds, hasFgRect, fgRect, localEls, localDialogs, maxNodes, swUia, budgetMs, isCommonDialog, isTinyNonFile);
                    }
                    catch { }
                }

                publishSnapshot();
            }
            swUia.Stop();
            _uiaMs = Math.Round(swUia.Elapsed.TotalMilliseconds, 1);
        }

        internal void JoinAndRead(int waitMs, out List<Dictionary<string, object>> elements, out List<string> dialogs, out string focusName, out string focusRole, out string focusText, out bool focusIsPassword, out double uiaMs)
        {
            _thread.Join(waitMs);
            lock (_lock)
            {
                elements = new List<Dictionary<string, object>>(_elements);
                dialogs = new List<string>(_dialogTexts);
            }
            focusName = _focusName;
            focusRole = _focusRole;
            focusText = _focusText;
            focusIsPassword = _focusIsPassword;
            uiaMs = _uiaMs;
        }
    }

    internal static class UiaInspector
    {
        private static readonly HashSet<ControlType> InteractiveTypes = new HashSet<ControlType>
        {
            ControlType.Button, ControlType.Edit, ControlType.Hyperlink, ControlType.MenuItem,
            ControlType.TabItem, ControlType.CheckBox, ControlType.RadioButton, ControlType.ComboBox,
            ControlType.ListItem, ControlType.Document, ControlType.TreeItem, ControlType.SplitButton,
            ControlType.Spinner
        };

        private static readonly Condition InteractiveUiaCondition = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Spinner)
        );

        private static readonly Condition OptionItemUiaCondition = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem)
        );

        private static readonly HashSet<string> ModalActionKeywords = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "确定", "确认", "取消", "关闭", "同意", "允许", "拒绝", "继续", "重试", "登录", "重新登录", "立即登录", "知道了", "好的", "忽略", "跳过",
            "ok", "confirm", "cancel", "close", "allow", "deny", "continue", "retry", "login", "sign in", "got it", "yes", "no", "accept"
        };

        internal static UiaScanJob StartAsync(IntPtr fgHwnd, Rectangle bounds, int maxNodes, int budgetMs)
        {
            return new UiaScanJob(fgHwnd, bounds, maxNodes, budgetMs);
        }

        internal static bool IsTinyNonCommonDialog(IntPtr hwnd, Rectangle targetBounds)
        {
            if (string.Equals(Win32Interop.GetWindowClassNameFast(hwnd), "#32770", StringComparison.Ordinal)) return false;
            Win32Interop.RECT r;
            if (!Win32Interop.GetWindowRect(hwnd, out r)) return false;
            double pArea = Math.Max(0, (double)(r.right - r.left) * Math.Max(0, r.bottom - r.top));
            double mArea = Math.Max(1.0, (double)targetBounds.Width * targetBounds.Height);
            return pArea > 0 && pArea <= mArea * 0.22;
        }

        internal static string ShortRole(ControlType ct)
        {
            if (ct == null) return "el";
            string s = ct.ProgrammaticName ?? "";
            int idx = s.LastIndexOf('.');
            return idx >= 0 ? s.Substring(idx + 1) : s;
        }

        private static bool IsMainWindowChromeControl(System.Windows.Rect rect, string name, bool isOwnedPopup, bool hasFgRect, Win32Interop.RECT fgRect)
        {
            if (isOwnedPopup || !hasFgRect) return false;
            double topOffset = rect.Top - fgRect.top;
            double rightOffset = fgRect.right - rect.Right;
            if (topOffset >= -8 && topOffset <= 125)
            {
                if (rightOffset >= -8 && rightOffset <= 240) return true;
                string trimmed = (name ?? "").Trim();
                if (trimmed.Equals("关闭", StringComparison.OrdinalIgnoreCase) || trimmed.Equals("Close", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("最小化", StringComparison.OrdinalIgnoreCase) || trimmed.Equals("Minimize", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("最大化", StringComparison.OrdinalIgnoreCase) || trimmed.Equals("Maximize", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("还原", StringComparison.OrdinalIgnoreCase) || trimmed.Equals("Restore", StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        internal static List<IntPtr> ResolveUiaTargetWindows(IntPtr fgHwnd)
        {
            var result = new List<IntPtr>(4);
            if (fgHwnd == IntPtr.Zero) return result;
            var seen = new HashSet<long>();
            Action<IntPtr> addIfValid = (h) =>
            {
                if (h == IntPtr.Zero || !seen.Add(h.ToInt64())) return;
                if (!Win32Interop.IsWindowVisible(h) || Win32Interop.IsIconic(h)) return;
                Win32Interop.RECT r;
                if (!Win32Interop.GetWindowRect(h, out r) || (r.right - r.left) < 40 || (r.bottom - r.top) < 30) return;
                result.Add(h);
            };
            try { addIfValid(Win32Interop.GetWindow(fgHwnd, Win32Interop.GW_ENABLEDPOPUP)); } catch { }
            try { addIfValid(Win32Interop.GetLastActivePopup(fgHwnd)); } catch { }

            uint fgPid = 0;
            try { Win32Interop.GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }
            if (fgPid != 0)
            {
                int foundAbove = 0;
                Win32Interop.EnumWindows((h, lp) =>
                {
                    if (h == fgHwnd || foundAbove >= 2) return false;
                    if (!Win32Interop.IsWindowVisible(h) || Win32Interop.IsIconic(h)) return true;
                    uint pid;
                    Win32Interop.GetWindowThreadProcessId(h, out pid);
                    if (pid == fgPid || Win32Interop.GetWindow(h, Win32Interop.GW_OWNER) == fgHwnd)
                    {
                        string cls = Win32Interop.GetWindowClassNameFast(h);
                        if (cls.IndexOf("tooltip", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                        Win32Interop.RECT r;
                        if (Win32Interop.GetWindowRect(h, out r) && (r.right - r.left) >= 80 && (r.bottom - r.top) >= 50)
                        {
                            addIfValid(h);
                            foundAbove++;
                        }
                    }
                    return true;
                }, IntPtr.Zero);
            }
            addIfValid(fgHwnd);
            return result;
        }

        private static void AddStatePropertiesToCache(CacheRequest cr)
        {
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            cr.Add(AutomationElement.IsOffscreenProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.Add(AutomationElement.IsPasswordProperty);
            cr.Add(ValuePattern.ValueProperty);
            cr.Add(TogglePattern.ToggleStateProperty);
            cr.Add(SelectionItemPattern.IsSelectedProperty);
            cr.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
        }

        private static void TryAddCachedElement(
            AutomationElement el, Rectangle monitorBounds, bool hasFgRect, Win32Interop.RECT fgRect,
            List<Dictionary<string, object>> output, List<string> dialogTexts, bool isOwnedPopup, bool collectDialogTexts)
        {
            var info = el.Cached;
            if (info.IsOffscreen || !info.IsEnabled) return;
            var rect = info.BoundingRectangle;
            if (rect.IsEmpty || double.IsInfinity(rect.Width) || double.IsNaN(rect.Width) || rect.Width < 8 || rect.Height < 8) return;
            if (rect.Right < monitorBounds.Left || rect.Left > monitorBounds.Right || rect.Bottom < monitorBounds.Top || rect.Top > monitorBounds.Bottom) return;

            string name = JsonRpcProtocol.Truncate(info.Name, 50);
            if (collectDialogTexts && info.ControlType == ControlType.Text && !string.IsNullOrEmpty(name) && dialogTexts.Count < 6)
            {
                if (!dialogTexts.Contains(name)) dialogTexts.Add(name);
                return;
            }
            if (!InteractiveTypes.Contains(info.ControlType) || info.ControlType == ControlType.Document) return;
            bool isEdit = (info.ControlType == ControlType.Edit || info.ControlType == ControlType.ComboBox || info.ControlType == ControlType.Spinner);
            if (string.IsNullOrEmpty(name) && !isEdit && !info.IsPassword) return;

            int cx = JsonRpcProtocol.ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
            int cy = JsonRpcProtocol.ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
            int nw = JsonRpcProtocol.ClampNorm(rect.Width * 1000.0 / Math.Max(1, monitorBounds.Width));
            int nh = JsonRpcProtocol.ClampNorm(rect.Height * 1000.0 / Math.Max(1, monitorBounds.Height));

            for (int k = 0; k < output.Count; k++)
            {
                if (Math.Abs(JsonRpcProtocol.GetInt(output[k], "x", -999) - cx) <= 10 &&
                    Math.Abs(JsonRpcProtocol.GetInt(output[k], "y", -999) - cy) <= 10 &&
                    string.Equals(JsonRpcProtocol.GetString(output[k], "n", ""), name, StringComparison.Ordinal)) return;
            }

            string val = null, checkedState = null;
            bool selected = false, expanded = false;
            try
            {
                if (!info.IsPassword && isEdit)
                {
                    string sv = el.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
                    if (!string.IsNullOrEmpty(sv)) val = JsonRpcProtocol.Truncate(sv, 48);
                }
                if (info.ControlType == ControlType.CheckBox || info.ControlType == ControlType.Button || info.ControlType == ControlType.MenuItem)
                {
                    object rawTog = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                    if (rawTog is ToggleState) checkedState = (ToggleState)rawTog == ToggleState.On ? "ON" : ((ToggleState)rawTog == ToggleState.Off ? "OFF" : "MIXED");
                }
                if (info.ControlType == ControlType.RadioButton || info.ControlType == ControlType.TabItem)
                {
                    object rawSel = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                    if (rawSel is bool)
                    {
                        if (info.ControlType == ControlType.RadioButton) checkedState = (bool)rawSel ? "ON" : "OFF";
                        else if ((bool)rawSel) selected = true;
                    }
                }
                if (info.ControlType == ControlType.ComboBox || info.ControlType == ControlType.Button || info.ControlType == ControlType.TreeItem)
                {
                    object rawExp = el.GetCachedPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
                    if (rawExp is ExpandCollapseState && ((ExpandCollapseState)rawExp == ExpandCollapseState.Expanded || (ExpandCollapseState)rawExp == ExpandCollapseState.PartiallyExpanded))
                        expanded = true;
                }
            }
            catch { }

            bool isChrome = IsMainWindowChromeControl(rect, name, isOwnedPopup, hasFgRect, fgRect);
            bool looksModal = isOwnedPopup || (!isChrome && info.ControlType == ControlType.Button && !string.IsNullOrEmpty(name) && ModalActionKeywords.Contains(name.Trim()));
            bool isForm = isEdit || info.ControlType == ControlType.CheckBox || info.ControlType == ControlType.RadioButton;
            int prio = isOwnedPopup ? 0 : (isChrome ? 3 : (looksModal || isForm ? 1 : 2));

            var item = new Dictionary<string, object>
            {
                { "r", ShortRole(info.ControlType) }, { "n", name }, { "x", cx }, { "y", cy }, { "w", nw }, { "h", nh },
                { "pw", info.IsPassword }, { "modal", looksModal }, { "_prio", prio }
            };
            if (!string.IsNullOrEmpty(val)) item["val"] = val;
            if (!string.IsNullOrEmpty(checkedState)) item["checked"] = checkedState;
            if (selected) item["sel"] = true;
            if (expanded) item["expanded"] = true;
            output.Add(item);
        }

        internal static void CollectUiaCachedBfs(
            AutomationElement root, Rectangle monitorBounds, bool hasFgRect, Win32Interop.RECT fgRect,
            List<Dictionary<string, object>> output, List<string> dialogTexts,
            int maxNodes, Stopwatch sw, int budgetMs, bool isOwnedPopup, bool collectDialogTexts)
        {
            var cr = new CacheRequest { TreeScope = TreeScope.Element | TreeScope.Children, TreeFilter = Automation.ControlViewCondition };
            AddStatePropertiesToCache(cr);

            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int expanded = 0;

            while (queue.Count > 0 && output.Count < maxNodes && expanded < 95 && sw.ElapsedMilliseconds < budgetMs)
            {
                var cur = queue.Dequeue();
                expanded++;
                AutomationElement cachedNode = null;
                try { cachedNode = cur.GetUpdatedCache(cr); } catch { continue; }
                if (cachedNode == null) continue;
                AutomationElementCollection children = null;
                try { children = cachedNode.CachedChildren; } catch { continue; }
                if (children == null) continue;

                int limit = Math.Min(children.Count, 120);
                for (int i = 0; i < limit && output.Count < maxNodes && sw.ElapsedMilliseconds < budgetMs; i++)
                {
                    try
                    {
                        var child = children[i];
                        var info = child.Cached;
                        TryAddCachedElement(child, monitorBounds, hasFgRect, fgRect, output, dialogTexts, isOwnedPopup, collectDialogTexts);
                        var cRect = info.BoundingRectangle;
                        bool visible = !info.IsOffscreen && info.IsEnabled && !cRect.IsEmpty && !double.IsInfinity(cRect.Width) && !double.IsNaN(cRect.Width) &&
                            cRect.Width >= 10 && cRect.Height >= 10 && cRect.Right >= monitorBounds.Left && cRect.Left <= monitorBounds.Right &&
                            cRect.Bottom >= monitorBounds.Top && cRect.Top <= monitorBounds.Bottom;
                        if (visible && queue.Count < 180)
                        {
                            var ct = info.ControlType;
                            if (ct == ControlType.Pane || ct == ControlType.Group || ct == ControlType.Window || ct == ControlType.Custom ||
                                ct == ControlType.ToolBar || ct == ControlType.Tab || ct == ControlType.Menu || ct == ControlType.MenuBar ||
                                ct == ControlType.Document || ct == ControlType.Table || ct == ControlType.DataItem ||
                                (ct == ControlType.List && output.Count < 24) || ((ct == ControlType.DataGrid || ct == ControlType.Tree) && output.Count < 16))
                                queue.Enqueue(child);
                        }
                    }
                    catch { }
                }
            }
        }

        internal static void CollectUiaElementsFast(
            AutomationElement root, Rectangle monitorBounds, bool hasFgRect, Win32Interop.RECT fgRect,
            List<Dictionary<string, object>> output, List<string> dialogTexts,
            int maxNodes, Stopwatch sw, int budgetMs, bool isOwnedPopup, bool useDescendantsFindAll)
        {
            if (useDescendantsFindAll)
            {
                var cr = new CacheRequest { TreeScope = TreeScope.Element };
                AddStatePropertiesToCache(cr);
                if (isOwnedPopup && dialogTexts.Count < 6)
                {
                    try
                    {
                        using (cr.Activate())
                        {
                            var texts = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                            if (texts != null)
                            {
                                for (int i = 0; i < texts.Count && dialogTexts.Count < 6 && sw.ElapsedMilliseconds < budgetMs; i++)
                                {
                                    try
                                    {
                                        var tInfo = texts[i].Cached;
                                        if (!tInfo.IsOffscreen)
                                        {
                                            string txt = JsonRpcProtocol.Truncate(tInfo.Name, 80);
                                            if (!string.IsNullOrEmpty(txt) && !dialogTexts.Contains(txt)) dialogTexts.Add(txt);
                                        }
                                    }
                                    catch { }
                                }
                            }
                        }
                    }
                    catch { }
                }
                AutomationElementCollection found = null;
                try { using (cr.Activate()) found = root.FindAll(TreeScope.Descendants, InteractiveUiaCondition); }
                catch { found = null; }
                if (found != null && found.Count > 0)
                {
                    int scanLimit = Math.Min(found.Count, 260);
                    for (int i = 0; i < scanLimit && output.Count < maxNodes && sw.ElapsedMilliseconds < budgetMs; i++)
                    {
                        try { TryAddCachedElement(found[i], monitorBounds, hasFgRect, fgRect, output, dialogTexts, isOwnedPopup, false); }
                        catch { }
                    }
                    if (output.Count > 0) return;
                }
            }

            CollectUiaCachedBfs(root, monitorBounds, hasFgRect, fgRect, output, dialogTexts, maxNodes, sw, budgetMs, isOwnedPopup, isOwnedPopup);
            if (output.Count == 0 && sw.ElapsedMilliseconds < budgetMs)
            {
                CollectUiaElementsFallback(root, monitorBounds, hasFgRect, fgRect, output, maxNodes, sw, budgetMs, isOwnedPopup);
            }
        }

        private static void CollectUiaElementsFallback(
            AutomationElement root, Rectangle monitorBounds, bool hasFgRect, Win32Interop.RECT fgRect,
            List<Dictionary<string, object>> output, int maxNodes, Stopwatch sw, int budgetMs, bool isOwnedPopup)
        {
            var walker = TreeWalker.ControlViewWalker;
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int visited = 0;
            while (queue.Count > 0 && output.Count < maxNodes && visited < 260 && sw.ElapsedMilliseconds < budgetMs)
            {
                var cur = queue.Dequeue();
                visited++;
                AutomationElement child = null;
                try { child = walker.GetFirstChild(cur); } catch { child = null; }
                int siblingCount = 0;
                while (child != null && output.Count < maxNodes && siblingCount < 45 && sw.ElapsedMilliseconds < budgetMs)
                {
                    siblingCount++;
                    try
                    {
                        var info = child.Current;
                        if (!info.IsOffscreen && info.IsEnabled)
                        {
                            var rect = info.BoundingRectangle;
                            if (!rect.IsEmpty && rect.Width >= 8 && rect.Height >= 8)
                            {
                                string name = JsonRpcProtocol.Truncate(info.Name, 50);
                                if (InteractiveTypes.Contains(info.ControlType) && (!string.IsNullOrEmpty(name) || info.ControlType == ControlType.Edit || info.ControlType == ControlType.Spinner || info.IsPassword))
                                {
                                    int cx = JsonRpcProtocol.ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
                                    int cy = JsonRpcProtocol.ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
                                    int nw = JsonRpcProtocol.ClampNorm(rect.Width * 1000.0 / Math.Max(1, monitorBounds.Width));
                                    int nh = JsonRpcProtocol.ClampNorm(rect.Height * 1000.0 / Math.Max(1, monitorBounds.Height));
                                    bool isChrome = IsMainWindowChromeControl(rect, name, isOwnedPopup, hasFgRect, fgRect);
                                    bool looksModal = isOwnedPopup || (!isChrome && info.ControlType == ControlType.Button && !string.IsNullOrEmpty(name) && ModalActionKeywords.Contains(name.Trim()));
                                    output.Add(new Dictionary<string, object>
                                    {
                                        { "r", ShortRole(info.ControlType) }, { "n", name }, { "x", cx }, { "y", cy }, { "w", nw }, { "h", nh },
                                        { "pw", info.IsPassword }, { "modal", looksModal }, { "_prio", isOwnedPopup ? 0 : (isChrome ? 3 : (looksModal ? 1 : 2)) }
                                    });
                                }
                                if (queue.Count < 180) queue.Enqueue(child);
                            }
                        }
                    }
                    catch { }
                    try { child = walker.GetNextSibling(child); } catch { child = null; }
                }
            }
        }

        internal static bool TrySelectDropdownOption(int x, int y, string optionText, Rectangle monitorBounds, out string method, out string matchedName)
        {
            method = "typeahead_enter";
            matchedName = "";
            if (x >= 0 && y >= 0) { InputActions.MoveNorm(x, y); Thread.Sleep(15); InputActions.SendMouseClick("left", 1); Thread.Sleep(130); }
            string target = (optionText ?? "").Trim();
            if (string.IsNullOrEmpty(target)) return false;

            var roots = new List<AutomationElement>();
            var seenHwnds = new HashSet<long>();
            IntPtr fgHwnd = Win32Interop.GetForegroundWindow();
            uint fgPid = 0;
            if (fgHwnd != IntPtr.Zero) try { Win32Interop.GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }

            Win32Interop.EnumWindows((h, lp) =>
            {
                if (roots.Count >= 4 || h == fgHwnd) return false;
                if (!Win32Interop.IsWindowVisible(h) || Win32Interop.IsIconic(h)) return true;
                uint pid;
                Win32Interop.GetWindowThreadProcessId(h, out pid);
                string cls = Win32Interop.GetWindowClassNameFast(h);
                if (string.Equals(cls, "ComboLBox", StringComparison.OrdinalIgnoreCase) || (fgPid != 0 && pid == fgPid && cls.IndexOf("tooltip", StringComparison.OrdinalIgnoreCase) < 0))
                {
                    Win32Interop.RECT r;
                    if (Win32Interop.GetWindowRect(h, out r) && (r.right - r.left) >= 30 && (r.bottom - r.top) >= 18 && seenHwnds.Add(h.ToInt64()))
                    {
                        try { var el = AutomationElement.FromHandle(h); if (el != null) roots.Add(el); } catch { }
                    }
                }
                return true;
            }, IntPtr.Zero);

            try
            {
                var focused = AutomationElement.FocusedElement;
                if (focused != null)
                {
                    var walker = TreeWalker.ControlViewWalker;
                    AutomationElement cur = focused;
                    for (int up = 0; up < 3 && cur != null; up++)
                    {
                        roots.Add(cur);
                        var p = walker.GetParent(cur);
                        if (p == null || p == AutomationElement.RootElement) break;
                        cur = p;
                        if (cur.Current.ControlType == ControlType.Window) break;
                    }
                }
            }
            catch { }

            var cr = new CacheRequest { TreeScope = TreeScope.Element };
            cr.Add(AutomationElement.NameProperty); cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty); cr.Add(AutomationElement.IsOffscreenProperty); cr.Add(AutomationElement.IsEnabledProperty);

            int bestScore = 0, bestCx = -1, bestCy = -1;
            string bestName = "";
            var sw = Stopwatch.StartNew();
            for (int rIdx = 0; rIdx < roots.Count && sw.ElapsedMilliseconds < 180 && bestScore < 3; rIdx++)
            {
                AutomationElementCollection items = null;
                try { using (cr.Activate()) items = roots[rIdx].FindAll(TreeScope.Descendants, OptionItemUiaCondition); }
                catch { continue; }
                if (items == null) continue;
                for (int i = 0; i < Math.Min(items.Count, 80); i++)
                {
                    try
                    {
                        var info = items[i].Cached;
                        if (info.IsOffscreen || !info.IsEnabled) continue;
                        string n = (info.Name ?? "").Trim();
                        if (string.IsNullOrEmpty(n)) continue;
                        int score = string.Equals(n, target, StringComparison.OrdinalIgnoreCase) ? 3 : (n.StartsWith(target, StringComparison.OrdinalIgnoreCase) ? 2 : (n.IndexOf(target, StringComparison.OrdinalIgnoreCase) >= 0 ? 1 : 0));
                        if (score <= bestScore) continue;
                        var rect = info.BoundingRectangle;
                        if (rect.IsEmpty || double.IsInfinity(rect.Width) || double.IsNaN(rect.Width) || rect.Width < 8 || rect.Height < 6) continue;
                        if (rect.Right < monitorBounds.Left || rect.Left > monitorBounds.Right || rect.Bottom < monitorBounds.Top || rect.Top > monitorBounds.Bottom) continue;
                        bestScore = score; bestName = n;
                        bestCx = JsonRpcProtocol.ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
                        bestCy = JsonRpcProtocol.ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
                        if (bestScore == 3) break;
                    }
                    catch { }
                }
            }
            if (bestScore > 0 && bestCx >= 0 && bestCy >= 0)
            {
                InputActions.MoveNorm(bestCx, bestCy);
                Thread.Sleep(15);
                InputActions.SendMouseClick("left", 1);
                method = "uia_popup_click";
                matchedName = bestName;
                return true;
            }
            string prefix = target.Length > 12 ? target.Substring(0, 12) : target;
            TextInputHelper.SendUnicodeText(prefix);
            Thread.Sleep(55);
            InputActions.SendKeyCombo("enter");
            method = "typeahead_enter";
            matchedName = prefix;
            return true;
        }
    }
}
