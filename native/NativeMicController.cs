using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace SrpgbNative
{
    internal static class NativeMicController
    {
        private const int WAVE_FORMAT_PCM = 1;
        private const uint CALLBACK_EVENT = 0x00050000;
        private const uint WHDR_DONE = 0x00000001;
        private const int SAMPLE_RATE = 16000;
        private const int CHUNK_SAMPLES = 960;
        private const int CHUNK_BYTES = CHUNK_SAMPLES * 2;
        private const int BUFFER_COUNT = 4;

        [StructLayout(LayoutKind.Sequential)]
        private struct WAVEFORMATEX
        {
            public ushort wFormatTag;
            public ushort nChannels;
            public uint nSamplesPerSec;
            public uint nAvgBytesPerSec;
            public ushort nBlockAlign;
            public ushort wBitsPerSample;
            public ushort cbSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WAVEHDR
        {
            public IntPtr lpData;
            public uint dwBufferLength;
            public uint dwBytesRecorded;
            public IntPtr dwUser;
            public uint dwFlags;
            public uint dwLoops;
            public IntPtr lpNext;
            public IntPtr reserved;
        }

        [DllImport("winmm.dll")] private static extern uint waveInGetNumDevs();
        [DllImport("winmm.dll")] private static extern int waveInOpen(out IntPtr phwi, uint uDeviceID, ref WAVEFORMATEX pwfx, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
        [DllImport("winmm.dll")] private static extern int waveInPrepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);
        [DllImport("winmm.dll")] private static extern int waveInUnprepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);
        [DllImport("winmm.dll")] private static extern int waveInAddBuffer(IntPtr hwi, IntPtr pwh, uint cbwh);
        [DllImport("winmm.dll")] private static extern int waveInStart(IntPtr hwi);
        [DllImport("winmm.dll")] private static extern int waveInReset(IntPtr hwi);
        [DllImport("winmm.dll")] private static extern int waveInClose(IntPtr hwi);

        private static readonly object MicLock = new object();
        private static Action<Dictionary<string, object>> _emit;
        private static volatile string _mode = "off";
        private static volatile bool _pttHeld = false;
        private static volatile bool _handleOpen = false;
        private static volatile bool _capturing = false;
        private static Thread _worker;
        private static AutoResetEvent _bufEvent;
        private static IntPtr _hWaveIn = IntPtr.Zero;

        internal static string CurrentMode { get { return _mode; } }
        internal static bool IsHandleOpen { get { return _handleOpen; } }
        internal static bool IsPttHeld { get { return _pttHeld; } }

        internal static void Init(Action<Dictionary<string, object>> emit)
        {
            _emit = emit;
        }

        internal static int GetDeviceCount()
        {
            try { return (int)waveInGetNumDevs(); } catch { return 0; }
        }

        internal static void SetPttHeld(bool held)
        {
            _pttHeld = held;
        }

        internal static Dictionary<string, object> GetStatus()
        {
            string key = PttKeyMapper.CurrentPttKey;
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "mode", _mode },
                { "handleOpen", _handleOpen },
                { "pttHeld", _pttHeld },
                { "pttKey", key },
                { "pttVk", PttKeyMapper.ToLegacyVk(key) },
                { "capturingPttKey", PttKeyMapper.CapturingPttKey },
                { "deviceCount", GetDeviceCount() }
            };
        }

        internal static Dictionary<string, object> Configure(string mode)
        {
            string norm = (mode ?? "off").Trim().ToLowerInvariant();
            if (norm != "always_on" && norm != "ptt") norm = "off";

            lock (MicLock)
            {
                if (norm == "off")
                {
                    _mode = "off";
                    _pttHeld = false;
                    StopCaptureLocked();
                    return GetStatus();
                }

                _mode = norm;
                if (!_handleOpen)
                {
                    string err = StartCaptureLocked();
                    if (!string.IsNullOrEmpty(err))
                    {
                        var st = GetStatus();
                        st["warning"] = err;
                        return st;
                    }
                }
                return GetStatus();
            }
        }

        internal static void Shutdown()
        {
            lock (MicLock)
            {
                _mode = "off";
                _pttHeld = false;
                StopCaptureLocked();
            }
        }

        private static string StartCaptureLocked()
        {
            if (GetDeviceCount() <= 0) return "no_microphone_device";

            _bufEvent = new AutoResetEvent(false);
            var fmt = new WAVEFORMATEX
            {
                wFormatTag = WAVE_FORMAT_PCM,
                nChannels = 1,
                nSamplesPerSec = SAMPLE_RATE,
                wBitsPerSample = 16,
                nBlockAlign = 2,
                nAvgBytesPerSec = SAMPLE_RATE * 2,
                cbSize = 0
            };

            IntPtr hwi;
            int rc = waveInOpen(out hwi, unchecked((uint)-1), ref fmt, _bufEvent.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CALLBACK_EVENT);
            if (rc != 0 || hwi == IntPtr.Zero)
            {
                try { _bufEvent.Dispose(); _bufEvent = null; } catch { }
                return "waveInOpen_failed_" + rc;
            }

            _hWaveIn = hwi;
            _handleOpen = true;
            _capturing = true;
            _worker = new Thread(() => CaptureLoop(hwi, _bufEvent)) { IsBackground = true, Name = "SrpgbMicCapture" };
            _worker.Start();
            return "";
        }

        private static void StopCaptureLocked()
        {
            _capturing = false;
            var ev = _bufEvent;
            if (ev != null) try { ev.Set(); } catch { }
            var w = _worker;
            _worker = null;
            if (w != null && w.IsAlive) try { w.Join(500); } catch { }
            if (_hWaveIn != IntPtr.Zero)
            {
                try { waveInReset(_hWaveIn); } catch { }
                try { waveInClose(_hWaveIn); } catch { }
                _hWaveIn = IntPtr.Zero;
            }
            _handleOpen = false;
            if (ev != null) { try { ev.Dispose(); } catch { } _bufEvent = null; }
        }

        private static void CaptureLoop(IntPtr hwi, AutoResetEvent ev)
        {
            uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
            var dataPtrs = new IntPtr[BUFFER_COUNT];
            var hdrPtrs = new IntPtr[BUFFER_COUNT];
            var scratch = new byte[CHUNK_BYTES];

            try
            {
                for (int i = 0; i < BUFFER_COUNT; i++)
                {
                    dataPtrs[i] = Marshal.AllocHGlobal(CHUNK_BYTES);
                    hdrPtrs[i] = Marshal.AllocHGlobal((int)hdrSize);
                    var hdr = new WAVEHDR { lpData = dataPtrs[i], dwBufferLength = CHUNK_BYTES };
                    Marshal.StructureToPtr(hdr, hdrPtrs[i], false);
                    waveInPrepareHeader(hwi, hdrPtrs[i], hdrSize);
                    waveInAddBuffer(hwi, hdrPtrs[i], hdrSize);
                }

                waveInStart(hwi);
                while (_capturing)
                {
                    try { ev.WaitOne(80); } catch { break; }
                    if (!_capturing) break;
                    for (int i = 0; i < BUFFER_COUNT && _capturing; i++)
                    {
                        var hdr = (WAVEHDR)Marshal.PtrToStructure(hdrPtrs[i], typeof(WAVEHDR));
                        if ((hdr.dwFlags & WHDR_DONE) == 0) continue;

                        int bytes = (int)Math.Min(CHUNK_BYTES, hdr.dwBytesRecorded);
                        if (bytes >= 64)
                        {
                            string curMode = _mode;
                            if ((curMode == "always_on" || (curMode == "ptt" && _pttHeld)) && _emit != null)
                            {
                                Marshal.Copy(dataPtrs[i], scratch, 0, bytes);
                                double sumSq = 0;
                                int samples = bytes / 2;
                                for (int s = 0; s < samples; s++)
                                {
                                    double norm = BitConverter.ToInt16(scratch, s * 2) / 32768.0;
                                    sumSq += norm * norm;
                                }
                                double rms = Math.Sqrt(sumSq / Math.Max(1, samples));
                                int rmsPct = Math.Min(100, (int)Math.Round((rms / 0.08) * 100.0));
                                byte[] slice = (bytes == CHUNK_BYTES) ? scratch : SubArray(scratch, bytes);
                                _emit(new Dictionary<string, object>
                                {
                                    { "event", "mic_pcm" },
                                    { "pcmBase64", Convert.ToBase64String(slice) },
                                    { "samples", samples },
                                    { "rms", Math.Round(rms, 5) },
                                    { "rmsPct", rmsPct },
                                    { "mode", curMode },
                                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                                });
                            }
                        }

                        if (_capturing)
                        {
                            hdr.dwBytesRecorded = 0;
                            hdr.dwFlags &= ~WHDR_DONE;
                            Marshal.StructureToPtr(hdr, hdrPtrs[i], false);
                            waveInAddBuffer(hwi, hdrPtrs[i], hdrSize);
                        }
                    }
                }
            }
            catch { }
            finally
            {
                try { waveInReset(hwi); } catch { }
                for (int i = 0; i < BUFFER_COUNT; i++)
                {
                    if (hdrPtrs[i] != IntPtr.Zero)
                    {
                        try { waveInUnprepareHeader(hwi, hdrPtrs[i], hdrSize); } catch { }
                        try { Marshal.FreeHGlobal(hdrPtrs[i]); } catch { }
                    }
                    if (dataPtrs[i] != IntPtr.Zero) try { Marshal.FreeHGlobal(dataPtrs[i]); } catch { }
                }
            }
        }

        private static byte[] SubArray(byte[] src, int len)
        {
            var dst = new byte[len];
            Buffer.BlockCopy(src, 0, dst, 0, len);
            return dst;
        }
    }
}
