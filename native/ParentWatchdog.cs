using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace SrpgbNative
{
    internal static class ParentWatchdog
    {
        private static int _exiting = 0;
        private static IntPtr _jobHandle = IntPtr.Zero;

        internal static void Start(string[] args)
        {
            InitKillOnCloseJob();

            int parentPid = 0;
            if (args != null)
            {
                for (int i = 0; i < args.Length - 1; i++)
                {
                    if (string.Equals(args[i], "--parent-pid", StringComparison.OrdinalIgnoreCase))
                    {
                        int.TryParse(args[i + 1], out parentPid);
                    }
                }
            }
            if (parentPid <= 0)
            {
                string envPid = Environment.GetEnvironmentVariable("SRPGB_PARENT_PID");
                if (!string.IsNullOrEmpty(envPid)) int.TryParse(envPid, out parentPid);
            }
            if (parentPid <= 0) return;

            IntPtr hParent = IntPtr.Zero;
            try
            {
                hParent = Win32Interop.OpenProcess(Win32Interop.SYNCHRONIZE, false, (uint)parentPid);
            }
            catch { }

            if (hParent == IntPtr.Zero)
            {
                EmergencyTeardownAndExit(0);
                return;
            }

            var wd = new Thread(() =>
            {
                try
                {
                    Win32Interop.WaitForSingleObject(hParent, Win32Interop.WAIT_INFINITE);
                }
                catch { }
                finally
                {
                    try { Win32Interop.CloseHandle(hParent); } catch { }
                    EmergencyTeardownAndExit(0);
                }
            })
            {
                IsBackground = true,
                Priority = ThreadPriority.Highest,
                Name = "SrpgbParentWatchdog"
            };
            wd.Start();
        }

        private static void InitKillOnCloseJob()
        {
            try
            {
                IntPtr job = Win32Interop.CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;
                var info = new Win32Interop.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = Win32Interop.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int sz = Marshal.SizeOf(typeof(Win32Interop.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(sz);
                try
                {
                    Marshal.StructureToPtr(info, ptr, false);
                    if (Win32Interop.SetInformationJobObject(job, Win32Interop.JobObjectExtendedLimitInformation, ptr, (uint)sz))
                    {
                        if (Win32Interop.AssignProcessToJobObject(job, Win32Interop.GetCurrentProcess()))
                        {
                            _jobHandle = job;
                            return;
                        }
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(ptr);
                }
                Win32Interop.CloseHandle(job);
            }
            catch { }
        }

        internal static void EmergencyTeardownAndExit(int exitCode)
        {
            if (Interlocked.Exchange(ref _exiting, 1) == 1) return;
            Program.Running = 0;
            InputHooks.DisarmAll();
            try { NativeMicController.Shutdown(); } catch { }
            try { NativeTtsController.Stop(false); } catch { }
            try { InputHooks.ReleaseAllInputs(); } catch { }
            try { InputHooks.UnhookAndStop(); } catch { }
            try { if (Program.OverlayHost != null) Program.OverlayHost.Dispose(); } catch { }
            try { if (Program.PetHost != null) Program.PetHost.Dispose(); } catch { }
            try
            {
                if (_jobHandle != IntPtr.Zero)
                {
                    Win32Interop.CloseHandle(_jobHandle);
                    _jobHandle = IntPtr.Zero;
                }
            }
            catch { }
            try { Win32Interop.TerminateProcess(Win32Interop.GetCurrentProcess(), (uint)exitCode); } catch { }
            Environment.Exit(exitCode);
        }
    }
}
