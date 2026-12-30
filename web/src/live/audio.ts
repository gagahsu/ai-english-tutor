import { downsample, fromPcm16, INPUT_RATE, loudness, OUTPUT_RATE, toPcm16 } from "./pcm";

/** The microphone and the speaker of a live class. Nothing is recorded. */
export interface AudioIO {
  /** Called about 25 times a second with 16 kHz samples while the microphone is on. */
  onMic(handler: (samples: Int16Array, level: number) => void): void;
  play(samples: Int16Array): void;
  /** Drops everything not played yet, when the student interrupts. */
  flush(): void;
  readonly playing: boolean;
  onIdle(handler: () => void): void;
  close(): void;
}

export class MicError extends Error {}

// Posts blocks of raw samples to the page; runs on the audio thread.
const WORKLET = `registerProcessor("mic", class extends AudioWorkletProcessor {
  constructor() { super(); this.block = new Float32Array(2048); this.at = 0; }
  process([input]) {
    const samples = input[0];
    if (samples) for (const s of samples) {
      this.block[this.at++] = s;
      if (this.at === this.block.length) { this.port.postMessage(this.block.slice()); this.at = 0; }
    }
    return true;
  }
});`;

export async function openAudio(): Promise<AudioIO> {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
    throw new MicError("這個瀏覽器不支援即時語音，請改用最新版 Chrome 或 Edge。");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : "";
    throw new MicError(
      name === "NotFoundError"
        ? "找不到麥克風，請接上麥克風後再試。"
        : name === "NotReadableError"
          ? "麥克風正被其他程式使用，請關閉後再試。"
          : "沒有麥克風權限，請在網址列左邊的圖示允許麥克風後再試。",
    );
  }
  const context = new AudioContext();
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
  try {
    await context.resume();
    await context.audioWorklet.addModule(url);
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    void context.close();
    throw new MicError("無法啟動音訊，請重新整理頁面後再試。");
  } finally {
    URL.revokeObjectURL(url);
  }

  let micHandler: (samples: Int16Array, level: number) => void = () => {};
  let idleHandler: () => void = () => {};
  const mic = new AudioWorkletNode(context, "mic", { numberOfOutputs: 0 });
  mic.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const samples = toPcm16(downsample(e.data, context.sampleRate, INPUT_RATE));
    micHandler(samples, loudness(samples));
  };
  context.createMediaStreamSource(stream).connect(mic);

  const speaker = createSpeaker(context, () => idleHandler());
  return {
    onMic: (handler) => void (micHandler = handler),
    onIdle: (handler) => void (idleHandler = handler),
    get playing() {
      return speaker.playing;
    },
    play: speaker.play,
    flush: speaker.flush,
    close() {
      micHandler = () => {};
      idleHandler = () => {};
      stream.getTracks().forEach((t) => t.stop());
      void context.close();
    },
  };
}

export type Speaker = Pick<AudioIO, "play" | "flush" | "playing"> & { close(): void };

/** Plays speech without opening the microphone. Call it from a click, or the browser keeps it silent. */
export function openSpeaker(onIdle: () => void): Speaker {
  const context = new AudioContext();
  void context.resume();
  const speaker = createSpeaker(context, () => onIdle());
  return {
    get playing() {
      return speaker.playing;
    },
    play: speaker.play,
    flush: speaker.flush,
    close: () => void context.close(),
  };
}

function createSpeaker(context: AudioContext, onIdle: () => void): Pick<AudioIO, "play" | "flush" | "playing"> {
  const queued = new Set<AudioBufferSourceNode>();
  let nextStart = 0;
  return {
    get playing() {
      return queued.size > 0;
    },
    play(samples) {
      if (!samples.length) return;
      const buffer = context.createBuffer(1, samples.length, OUTPUT_RATE);
      buffer.getChannelData(0).set(fromPcm16(samples));
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      // A short lead-in hides network jitter at the start of a sentence.
      if (nextStart < context.currentTime) nextStart = context.currentTime + 0.08;
      node.start(nextStart);
      nextStart += buffer.duration;
      queued.add(node);
      node.onended = () => {
        if (queued.delete(node) && !queued.size) onIdle();
      };
    },
    flush() {
      const nodes = [...queued];
      queued.clear();
      nextStart = 0;
      nodes.forEach((n) => n.stop());
      if (nodes.length) onIdle();
    },
  };
}
