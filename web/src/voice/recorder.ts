// Records the microphone in memory and returns a 16 kHz mono WAV, the format Whisper reads
// directly, so neither side needs ffmpeg. The audio is dropped once it has been transcribed.

const SAMPLE_RATE = 16_000;
/** Keeps a forgotten recording under the server's upload limit. */
const MAX_RECORDING_MS = 4.5 * 60_000;

export interface WavRecording {
  /** Ends the recording; resolves with null when nothing audible was said. */
  stop(): Promise<Blob | null>;
  abort(): void;
}

export const canRecord = (): boolean =>
  typeof MediaRecorder !== "undefined" && typeof OfflineAudioContext !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

/** Rejects with the getUserMedia DOMException when the microphone cannot be opened. */
export async function recordWav(onTimeUp: () => void): Promise<WavRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const release = () => stream.getTracks().forEach((t) => t.stop());
  let recorder: MediaRecorder;
  const chunks: Blob[] = [];
  let stopped: Promise<void>;
  try {
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    // Also fires by itself when the microphone is unplugged; what was heard so far is kept.
    stopped = new Promise((resolve) => (recorder.onstop = () => resolve()));
    recorder.start();
  } catch (err) {
    release();
    throw err;
  }
  const timer = setTimeout(onTimeUp, MAX_RECORDING_MS);
  const end = () => {
    clearTimeout(timer);
    if (recorder.state !== "inactive") recorder.stop();
  };
  return {
    async stop() {
      end();
      await stopped;
      release();
      const encoded = await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer();
      if (!encoded.byteLength) return null;
      // Decoding through a 16 kHz context also resamples.
      const audio = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(encoded);
      const samples = audio.getChannelData(0);
      return isSilent(samples) ? null : encodeWav(samples);
    },
    abort() {
      end();
      release();
    },
  };
}

/** Whisper invents text for silence, so a recording without any sound is never sent. */
export function isSilent(samples: Float32Array, sampleRate = SAMPLE_RATE): boolean {
  const window = sampleRate / 10;
  for (let start = 0; start + window <= samples.length; start += window) {
    let sum = 0;
    for (let i = start; i < start + window; i++) sum += samples[i]! ** 2;
    if (Math.sqrt(sum / window) > 0.003) return false;
  }
  return true;
}

export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Blob {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const ascii = (offset: number, text: string) => [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return new Blob([view.buffer as ArrayBuffer], { type: "audio/wav" });
}
