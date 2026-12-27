using System;
using System.Collections.Generic;
using System.IO;
using System.Media;
using System.Threading;
using Windows.Media.SpeechSynthesis;

namespace SrpgbNative
{
    internal static class NativeTtsController
    {
        private static readonly object TtsLock = new object();
        private static Action<Dictionary<string, object>> _emit;
        private static SoundPlayer _player;
        private static MemoryStream _activeStream;
        private static System.Threading.Timer _finishTimer;
        private static int _playSeq = 0;
        private static volatile bool _speaking = false;

        internal static void Init(Action<Dictionary<string, object>> emit)
        {
            _emit = emit;
        }

        internal static List<string> ListVoiceNames()
        {
            var names = new List<string>();
            try
            {
                foreach (var v in SpeechSynthesizer.AllVoices) names.Add(v.DisplayName);
            }
            catch { }
            return names;
        }

        internal static List<Dictionary<string, object>> ListVoicesDetailed()
        {
            var list = new List<Dictionary<string, object>>();
            try
            {
                foreach (var v in SpeechSynthesizer.AllVoices)
                {
                    list.Add(new Dictionary<string, object>
                    {
                        { "name", v.DisplayName },
                        { "language", v.Language },
                        { "gender", v.Gender.ToString() }
                    });
                }
            }
            catch { }
            return list;
        }

        internal static Dictionary<string, object> SpeakText(string text, string voiceHint, bool dryRun)
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "empty text" } };
            }
            try
            {
                byte[] wavBytes = null;
                string selectedVoice = "";
                WinRtBridge.RunOnMta(() =>
                {
                    using (var synth = new SpeechSynthesizer())
                    {
                        VoiceInformation matched = null;
                        if (!string.IsNullOrEmpty(voiceHint))
                        {
                            foreach (var v in SpeechSynthesizer.AllVoices)
                            {
                                if (v.DisplayName.IndexOf(voiceHint, StringComparison.OrdinalIgnoreCase) >= 0) { matched = v; break; }
                            }
                        }
                        if (matched == null)
                        {
                            foreach (var v in SpeechSynthesizer.AllVoices)
                            {
                                if (v.Language.StartsWith("zh", StringComparison.OrdinalIgnoreCase)) { matched = v; break; }
                            }
                        }
                        if (matched != null) synth.Voice = matched;
                        selectedVoice = synth.Voice != null ? synth.Voice.DisplayName : "default";

                        using (var stream = WinRtBridge.WaitWinRt(synth.SynthesizeTextToStreamAsync(text), 4000))
                        {
                            uint sz = (uint)stream.Size;
                            wavBytes = new byte[sz];
                            using (var dr = new Windows.Storage.Streams.DataReader(stream.GetInputStreamAt(0)))
                            {
                                WinRtBridge.WaitWinRt(dr.LoadAsync(sz), 3000);
                                dr.ReadBytes(wavBytes);
                            }
                        }
                    }
                    return true;
                }, 5000);

                int durationMs = EstimateWavDurationMs(wavBytes);
                if (!dryRun) PlayWavBytesInternal(wavBytes, selectedVoice, durationMs);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "voice", selectedVoice },
                    { "wavBytes", wavBytes.Length },
                    { "durationMs", durationMs },
                    { "dryRun", dryRun }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
            }
        }

        internal static Dictionary<string, object> PlayWavBase64(string wavBase64, string voiceLabel, bool dryRun)
        {
            if (string.IsNullOrEmpty(wavBase64))
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "empty wavBase64" } };
            }
            try
            {
                byte[] wavBytes = Convert.FromBase64String(wavBase64);
                int durationMs = EstimateWavDurationMs(wavBytes);
                if (!dryRun) PlayWavBytesInternal(wavBytes, voiceLabel ?? "cloud", durationMs);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "voice", voiceLabel ?? "cloud" },
                    { "wavBytes", wavBytes.Length },
                    { "durationMs", durationMs },
                    { "dryRun", dryRun }
                };
            }
            catch (Exception ex)
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
            }
        }

        private static int EstimateWavDurationMs(byte[] wav)
        {
            if (wav == null || wav.Length < 44) return 400;
            try
            {
                int byteRate = BitConverter.ToInt32(wav, 28);
                if (byteRate > 1000) return Math.Max(120, (int)Math.Round(((wav.Length - 44) * 1000.0) / byteRate));
            }
            catch { }
            return Math.Max(300, wav.Length / 32);
        }

        private static void PlayWavBytesInternal(byte[] wavBytes, string voiceLabel, int durationMs)
        {
            int seq;
            lock (TtsLock)
            {
                StopLocked();
                seq = ++_playSeq;
                _activeStream = new MemoryStream(wavBytes, false);
                _player = new SoundPlayer(_activeStream);
                _speaking = true;
                _player.Play();
                _finishTimer = new System.Threading.Timer(_ =>
                {
                    bool emitEnd = false;
                    lock (TtsLock)
                    {
                        if (_playSeq == seq && _speaking)
                        {
                            _speaking = false;
                            CleanupPlayerLocked();
                            emitEnd = true;
                        }
                    }
                    if (emitEnd && _emit != null)
                    {
                        _emit(new Dictionary<string, object>
                        {
                            { "event", "tts_state" }, { "speaking", false }, { "voice", voiceLabel },
                            { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                        });
                    }
                }, null, durationMs + 60, Timeout.Infinite);
            }

            if (_emit != null)
            {
                _emit(new Dictionary<string, object>
                {
                    { "event", "tts_state" }, { "speaking", true }, { "voice", voiceLabel },
                    { "durationMs", durationMs }, { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
            }
        }

        internal static void Stop(bool emitEvent)
        {
            bool wasSpeaking;
            lock (TtsLock)
            {
                wasSpeaking = _speaking;
                StopLocked();
            }
            if (wasSpeaking && emitEvent && _emit != null)
            {
                _emit(new Dictionary<string, object>
                {
                    { "event", "tts_state" }, { "speaking", false }, { "interrupted", true },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
            }
        }

        private static void StopLocked()
        {
            _playSeq++;
            _speaking = false;
            try { if (_finishTimer != null) { _finishTimer.Dispose(); _finishTimer = null; } } catch { }
            try { if (_player != null) _player.Stop(); } catch { }
            CleanupPlayerLocked();
        }

        private static void CleanupPlayerLocked()
        {
            try { if (_player != null) { _player.Dispose(); _player = null; } } catch { }
            try { if (_activeStream != null) { _activeStream.Dispose(); _activeStream = null; } } catch { }
        }
    }
}
