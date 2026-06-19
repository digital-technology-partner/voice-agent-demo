import { useState, useEffect, useRef, useCallback } from "react";
import { RealtimeClient } from "@openai/realtime-api-beta";
// @ts-expect-error - External library without type definitions
import { WavRecorder, WavStreamPlayer } from "./lib/wavtools/index.js";
import { REALTIME_MODEL, instructions } from "./conversation_config.js";
import "./App.css";

const clientRef = { current: null as RealtimeClient | null };
const wavRecorderRef = { current: null as WavRecorder | null };
const wavStreamPlayerRef = { current: null as (WavStreamPlayer | BufferSourcePlayer) | null };

type BufferSourcePlayer = {
  context: AudioContext | null;
  connect: () => Promise<true>;
  add16BitPCM: (arrayBuffer: ArrayBuffer | Int16Array, trackId?: string) => Int16Array;
  interrupt: () => Promise<null>;
};

type BeaconPayload = Record<string, unknown>;

function sendBrowserBeacon(event: string, payload: BeaconPayload = {}) {
  try {
    const client = clientRef.current as any;
    const realtime = client?.realtime;
    if (!realtime?.isConnected?.()) return;
    realtime.send("dora.browser_beacon", {
      beacon: {
        event,
        runId: new URLSearchParams(window.location.search).get("run") || undefined,
        ...payload,
      },
    });
  } catch (error) {
    console.warn("[DoraBeacon] websocket send failed", error);
  }
}

let audioDeltasReceived = 0;
let sourceStartedCount = 0;
let audioDeltaBeaconInterval: ReturnType<typeof setInterval> | null = null;

function createBufferSourcePlayer(sampleRate = 24000): BufferSourcePlayer {
  let context: AudioContext | null = null;
  let nextStartTime = 0;
  let resumeInterval: ReturnType<typeof setInterval> | null = null;

  const resume = async (reason: string) => {
    if (!context) throw new Error("Cannot resume before connect()");
    console.info("[DoraBufferAudio] AudioContext resume attempt", {
      reason,
      beforeState: context.state,
    });
    const outcome = await Promise.race([
      context.resume().then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 400)),
    ]);
    console.info("[DoraBufferAudio] AudioContext resume result", {
      reason,
      outcome,
      afterState: context.state,
    });
  };

  return {
    get context() {
      return context;
    },
    async connect() {
      context = new AudioContext({ sampleRate });
      nextStartTime = context.currentTime;
      console.info("[DoraBufferAudio] connect initial", {
        requestedSampleRate: sampleRate,
        actualSampleRate: context.sampleRate,
        state: context.state,
      });
      context.addEventListener("statechange", () => {
        console.info("[DoraBufferAudio] AudioContext statechange", { state: context?.state });
      });
      await resume("initial-connect");
      if (resumeInterval) clearInterval(resumeInterval);
      resumeInterval = setInterval(async () => {
        if (!context) return;
        if (context.state === "suspended") await resume("retry-loop");
        else if (resumeInterval) {
          console.info("[DoraBufferAudio] AudioContext running; clearing retry loop", { state: context.state });
          clearInterval(resumeInterval);
          resumeInterval = null;
        }
      }, 500);
      return true;
    },
    add16BitPCM(arrayBuffer, trackId = "default") {
      if (!context) throw new Error("Not connected, please call .connect() first");
      const pcm16 = arrayBuffer instanceof Int16Array ? arrayBuffer : new Int16Array(arrayBuffer);
      const float32 = new Float32Array(pcm16.length);
      let peak = 0;
      for (let i = 0; i < pcm16.length; i += 1) {
        const sample = Math.max(-1, Math.min(1, pcm16[i] / 32768));
        float32[i] = sample;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
      }
      const buffer = context.createBuffer(1, float32.length, sampleRate);
      buffer.getChannelData(0).set(float32);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const startAt = Math.max(context.currentTime + 0.02, nextStartTime);
      try {
        source.start(startAt);
        sourceStartedCount += 1;
        sendBrowserBeacon("source_started", { count: sourceStartedCount });
      } catch (error) {
        sendBrowserBeacon("playback_error", { message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      nextStartTime = startAt + buffer.duration;
      console.info("[DoraBufferAudio] played PCM chunk via AudioBufferSourceNode", {
        trackId,
        samples: pcm16.length,
        durationMs: Math.round(buffer.duration * 1000),
        peak: Number(peak.toFixed(4)),
        contextState: context.state,
        startAt: Number(startAt.toFixed(3)),
        queuedUntil: Number(nextStartTime.toFixed(3)),
      });
      return pcm16;
    },
    async interrupt() {
      return null;
    },
  };
}

export function App() {
  const params = new URLSearchParams(window.location.search);
  const RELAY_SERVER_URL = params.get("wss");
  const playbackMode = params.get("playback") === "buffer" ? "buffer" : "worklet";
  const [connectionStatus, setConnectionStatus] = useState<
    "disconnected" | "connecting" | "connected"
  >("disconnected");

  if (!clientRef.current) {
    clientRef.current = new RealtimeClient({
      url: RELAY_SERVER_URL || undefined,
    });
  }
  if (!wavRecorderRef.current) {
    wavRecorderRef.current = new WavRecorder({ sampleRate: 24000 });
  }
  if (!wavStreamPlayerRef.current) {
    wavStreamPlayerRef.current = playbackMode === "buffer"
      ? createBufferSourcePlayer(24000)
      : new WavStreamPlayer({ sampleRate: 24000 });
    console.info("[DoraAudio] playback mode", { playbackMode });
  }
  const isConnectedRef = useRef(false);
  const connectConversation = useCallback(async () => {
    if (isConnectedRef.current) return;
    isConnectedRef.current = true;
    setConnectionStatus("connecting");
    const client = clientRef.current;
    const wavRecorder = wavRecorderRef.current;
    const wavStreamPlayer = wavStreamPlayerRef.current;
    if (!client || !wavRecorder || !wavStreamPlayer) return;

    try {
      // Connect to audio output first. Recall Output Media does not need local
      // microphone permission for Dora to speak; if getUserMedia is blocked,
      // we still want the Realtime connection and initial audio proof to run.
      await wavStreamPlayer.connect();

      // Connect to realtime API
      await client.connect();
      sendBrowserBeacon("wss_connected");
      if (audioDeltaBeaconInterval) clearInterval(audioDeltaBeaconInterval);
      audioDeltaBeaconInterval = setInterval(() => {
        sendBrowserBeacon("audio_deltas_received", { count: audioDeltasReceived });
      }, 5000);
      setConnectionStatus("connected");

      let microphoneReady = false;
      try {
        await wavRecorder.begin();
        microphoneReady = true;
        console.info("[DoraAudio] microphone capture ready");
      } catch (microphoneError) {
        console.warn("[DoraAudio] microphone capture unavailable; continuing output-only", microphoneError);
      }
      setConnectionStatus("connected");

      client.updateSession({
        instructions,
        voice: "alloy",
        input_audio_transcription: { model: "whisper-1" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 3000,
        },
      });

      client.on("error", (event: any) => {
        console.error(event);
        sendBrowserBeacon("playback_error", { message: JSON.stringify(event).slice(0, 500) });
        setConnectionStatus("disconnected");
      });

      client.on("disconnected", () => {
        setConnectionStatus("disconnected");
      });

      client.sendUserMessageContent([
        {
          type: `input_text`,
          text: `Start the Dora three-question Teams assessment proof now.`,
        },
      ]);

      if (microphoneReady) {
        // Check if we're already recording before trying to pause
        if (wavRecorder.recording) {
          await wavRecorder.pause();
        }

        // Check if we're already paused before trying to record
        if (!wavRecorder.recording) {
          await wavRecorder.record((data: { mono: Float32Array }) =>
            client.appendInputAudio(data.mono)
          );
        }
      }
    } catch (error) {
      console.error("Connection error:", error);
      sendBrowserBeacon("playback_error", { message: error instanceof Error ? error.message : String(error) });
      setConnectionStatus("disconnected");
    }
  }, []);

  const errorMessage = !RELAY_SERVER_URL
    ? 'Missing required "wss" parameter in URL'
    : (() => {
        try {
          new URL(RELAY_SERVER_URL);
          return null;
        } catch {
          return 'Invalid URL format for "wss" parameter';
        }
      })();

  /**
   * Core RealtimeClient and audio capture setup
   * Set all of our instructions, tools, events and more
   */
  useEffect(() => {
    // Only run the effect if there's no error
    if (!errorMessage) {
      connectConversation();
      const wavStreamPlayer = wavStreamPlayerRef.current;
      const client = clientRef.current;
      if (!client || !wavStreamPlayer) return;

      // The server-side OpenAI connection is pinned to the same mini Realtime model.
      console.info(`Dora Realtime model: ${REALTIME_MODEL}`);

      // handle realtime events from client + server for event logging
      client.on("error", (event: any) => {
        console.error(event);
        sendBrowserBeacon("playback_error", { message: JSON.stringify(event).slice(0, 500) });
      });
      client.on("conversation.interrupted", async () => {
        const trackSampleOffset = await wavStreamPlayer.interrupt();
        if (trackSampleOffset?.trackId) {
          const { trackId, offset } = trackSampleOffset;
          await client.cancelResponse(trackId, offset);
        }
      });
      client.on("conversation.updated", async ({ item, delta }: any) => {
        client.conversation.getItems();
        console.info('[DoraAudio] conversation.updated', {
          itemId: item?.id,
          itemStatus: item?.status,
          itemType: item?.type,
          deltaKeys: delta ? Object.keys(delta) : [],
          hasDeltaAudio: Boolean(delta?.audio),
          deltaAudioBytes: delta?.audio?.byteLength ?? delta?.audio?.length ?? 0,
          formattedAudioLength: item?.formatted?.audio?.length ?? 0,
          audioContextState: wavStreamPlayer.context?.state,
        });
        if (delta?.audio) {
          audioDeltasReceived += 1;
          sendBrowserBeacon("ctx_state", { state: wavStreamPlayer.context?.state || "unknown" });
          try {
            wavStreamPlayer.add16BitPCM(delta.audio, item.id);
          } catch (error) {
            sendBrowserBeacon("playback_error", { message: error instanceof Error ? error.message : String(error) });
            throw error;
          }
        }
        if (item.status === "completed" && item.formatted.audio?.length) {
          const wavFile = await WavRecorder.decode(
            item.formatted.audio,
            24000,
            24000
          );
          item.formatted.file = wavFile;
        }
      });

      return () => {
        if (audioDeltaBeaconInterval) {
          clearInterval(audioDeltaBeaconInterval);
          audioDeltaBeaconInterval = null;
        }
        client.reset();
      };
    }
  }, [errorMessage]);

  return (
    <div className="app-container">
      <div className="status-indicator">
        <div
          className={`status-dot ${
            errorMessage ? "disconnected" : connectionStatus
          }`}
        />
        <div className="status-text">
          <div className="status-label">
            {errorMessage
              ? "Error:"
              : connectionStatus === "connecting"
              ? "Connecting to:"
              : connectionStatus === "connected"
              ? "Connected to:"
              : "Failed to connect to:"}
          </div>
          <div className="status-url">{errorMessage || RELAY_SERVER_URL}</div>
        </div>
      </div>
    </div>
  );
}

export default App;
