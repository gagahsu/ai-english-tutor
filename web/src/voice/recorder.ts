// Records one answer in memory so the server can transcribe it. Nothing is stored.

export interface Recorder {
  /** Stops and returns the recording, or null when nothing could be recorded. */
  stop(): Promise<Blob | null>;
  abort(): void;
}

export function startRecorder(): Recorder {
  const chunks: Blob[] = [];
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let stopped = false;
  const release = () => stream?.getTracks().forEach((t) => t.stop());

  const ready = (async () => {
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (stopped) return release();
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.start();
  })().catch(release);

  return {
    async stop() {
      stopped = true;
      await ready;
      const active = recorder;
      if (!active) return null;
      if (active.state !== "inactive") {
        await new Promise<void>((resolve) => {
          active.onstop = () => resolve();
          active.stop();
        });
      }
      release();
      return chunks.length ? new Blob(chunks, { type: active.mimeType || "audio/webm" }) : null;
    },
    abort() {
      stopped = true;
      if (recorder && recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}
