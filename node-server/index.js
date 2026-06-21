import WebSocket, { WebSocketServer } from "ws";
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

export const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";

export function getRealtimeModel(env = process.env) {
  return env.OPENAI_REALTIME_MODEL || "gpt-realtime-2";
}

export function buildRealtimeUrl(model) {
  return `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(model)}`;
}

dotenv.config();

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REALTIME_MODEL = getRealtimeModel();
const BEACON_LOG_FILE = process.env.DORA_BEACON_LOG_FILE || path.resolve(process.cwd(), "tmp/dora-browser-beacons.jsonl");
const TRANSCRIPT_DIR = process.env.DORA_TRANSCRIPT_DIR || path.resolve(path.dirname(BEACON_LOG_FILE), "transcripts");

function appendJsonl(filePath, entry) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
}

function safeRunId(value) {
  return String(value || "unknown-run").trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "unknown-run";
}

export function transcriptPathForRun(runId, transcriptDir = TRANSCRIPT_DIR) {
  return path.join(transcriptDir, `${safeRunId(runId)}-transcript.jsonl`);
}

function redactString(value) {
  return value
    .replace(/https:\/\/teams\.microsoft\.com\/\S+/gi, "[REDACTED_TEAMS_URL]")
    .replace(/https:\/\/[^\s"']*(?:sig|signature|token|X-Amz-Signature|se=|sp=)[^\s"']*/gi, "[REDACTED_SIGNED_URL]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED_BEARER_TOKEN]")
    .replace(/\b(?:RECALL_API_KEY|OPENAI_API_KEY)\s*=\s*\S+/gi, "[REDACTED_API_KEY]")
    .replace(/\bpassword\s*[:=]\s*\S+/gi, "password=[REDACTED_PASSWORD]");
}

function redactValue(value) {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactValue(child)]));
  }
  return value;
}

export function persistTranscriptBeacon(payload, transcriptDir = TRANSCRIPT_DIR) {
  if (!["transcript_turn", "transcript_snapshot"].includes(payload?.event)) return undefined;
  const filePath = transcriptPathForRun(payload.runId, transcriptDir);
  appendJsonl(filePath, redactValue({
    source: payload.source || "raw_ga_page",
    event: payload.event,
    runId: payload.runId,
    turn: payload.turn,
    transcript: payload.transcript,
  }));
  return filePath;
}

const BETA_TO_GA_AUDIO_FORMAT = {
  pcm16: "audio/pcm",
  g711_ulaw: "audio/pcmu",
  g711_alaw: "audio/pcma",
};

function normalizeAudioFormat(format) {
  if (!format) return format;
  const type = BETA_TO_GA_AUDIO_FORMAT[format] || format;
  return type === "audio/pcm" ? { type, rate: 24000 } : { type };
}

function writeBeacon(entry) {
  appendJsonl(BEACON_LOG_FILE, entry);
  console.log(`[DoraBeacon] ${JSON.stringify(entry)}`);
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk.toString();
      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

export async function handleBeaconRequest(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
    });
    res.end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "Access-Control-Allow-Origin": "*" });
    res.end("method not allowed");
    return;
  }
  try {
    const payload = await parseJsonBody(req);
    writeBeacon({ source: "browser", ...payload });
    const transcriptFile = persistTranscriptBeacon(payload);
    if (transcriptFile) writeBeacon({ source: "relay", event: "transcript_persisted", runId: payload.runId, transcriptFile });
    res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
    res.end();
  } catch (error) {
    writeBeacon({ source: "server", event: "beacon_parse_error", message: error.message });
    res.writeHead(400, { "Access-Control-Allow-Origin": "*" });
    res.end("bad beacon");
  }
}

export function relayJson(target, event, label) {
  if (target.readyState !== WebSocket.OPEN) return false;
  let eventType = "unknown";
  try {
    const parsed = typeof event === "string" ? JSON.parse(event) : JSON.parse(event.toString());
    eventType = parsed.type || "unknown";
    const transcript = parsed.transcript || parsed.delta || parsed.item?.content?.map?.((part) => part.transcript || part.text).filter(Boolean).join(" ");
    if (parsed.type?.includes("transcription") || parsed.type?.includes("transcript") || parsed.type === "response.audio_transcript.delta") {
      console.log(`Relaying "${parsed.type || "unknown"}" to ${label}: ${JSON.stringify(transcript || "").slice(0, 500)}`);
    } else if (parsed.type === "error") {
      console.log(`Relaying "error" to ${label}: ${JSON.stringify(parsed.error || parsed).slice(0, 500)}`);
    } else {
      console.log(`Relaying "${parsed.type || "unknown"}" to ${label}`);
    }
  } catch {
    console.log(`Relaying event to ${label}`);
  }
  target.send(event);
  if (label === "Client") {
    console.log(`FORWARDED_TO_BROWSER: ${eventType}`);
  }
  return true;
}

export function normalizeServerEventForBeta(eventText) {
  const event = JSON.parse(eventText);
  const eventTypeMap = {
    "conversation.item.added": "conversation.item.created",
    "response.output_audio.delta": "response.audio.delta",
    "response.output_audio.done": "response.audio.done",
    "response.output_audio_transcript.delta": "response.audio_transcript.delta",
    "response.output_audio_transcript.done": "response.audio_transcript.done",
    "response.output_text.delta": "response.text.delta",
    "response.output_text.done": "response.text.done",
  };
  if (eventTypeMap[event.type]) event.type = eventTypeMap[event.type];
  return JSON.stringify(event);
}

export function relayServerEventToClient(browserWs, eventText, { raw = false } = {}) {
  relayJson(browserWs, raw ? eventText : normalizeServerEventForBeta(eventText), "Client");
}

export function normalizeClientEventForGa(eventText) {
  const event = JSON.parse(eventText);
  if (event.type === "session.update" && event.session) {
    if (!event.session.type) event.session.type = "realtime";

    if (event.session.voice) {
      event.session.audio = event.session.audio || {};
      event.session.audio.output = event.session.audio.output || {};
      event.session.audio.output.voice = event.session.voice;
      delete event.session.voice;
    }

    if (event.session.input_audio_format) {
      event.session.audio = event.session.audio || {};
      event.session.audio.input = event.session.audio.input || {};
      event.session.audio.input.format = normalizeAudioFormat(event.session.input_audio_format);
      delete event.session.input_audio_format;
    }

    if (event.session.output_audio_format) {
      event.session.audio = event.session.audio || {};
      event.session.audio.output = event.session.audio.output || {};
      event.session.audio.output.format = normalizeAudioFormat(event.session.output_audio_format);
      delete event.session.output_audio_format;
    }

    if (Object.hasOwn(event.session, "turn_detection")) {
      event.session.audio = event.session.audio || {};
      event.session.audio.input = event.session.audio.input || {};
      if (event.session.turn_detection) {
        event.session.audio.input.turn_detection = event.session.turn_detection;
      }
      delete event.session.turn_detection;
    }

    if (Object.hasOwn(event.session, "input_audio_transcription")) {
      event.session.audio = event.session.audio || {};
      event.session.audio.input = event.session.audio.input || {};
      if (event.session.input_audio_transcription) {
        event.session.audio.input.transcription = event.session.input_audio_transcription;
      }
      delete event.session.input_audio_transcription;
    }

    // The GA Realtime API does not accept the beta client's session.temperature field.
    delete event.session.temperature;
    delete event.session.max_response_output_tokens;

    if (event.session.modalities) {
      // gpt-realtime-mini accepts either ['audio'] or ['text'], not ['audio', 'text'].
      // The beta browser client requests both; for the Teams audio proof, force audio.
      event.session.output_modalities = event.session.modalities.includes("audio") ? ["audio"] : event.session.modalities;
      delete event.session.modalities;
    }

    if (event.session.output_modalities?.includes?.("audio")) {
      event.session.output_modalities = ["audio"];
    }
  }

  if (event.type === "response.create" && event.response?.modalities) {
    // gpt-realtime-mini accepts either ['audio'] or ['text'], not ['audio', 'text'].
    event.response.output_modalities = event.response.modalities.includes("audio") ? ["audio"] : event.response.modalities;
    delete event.response.modalities;
  }

  if (event.type === "response.create" && event.response?.output_modalities?.includes?.("audio")) {
    event.response.output_modalities = ["audio"];
  }
  return JSON.stringify(event);
}

function relayClientEventToOpenAI(openaiWs, eventText) {
  relayJson(openaiWs, normalizeClientEventForGa(eventText), "OpenAI");
}

export function attachRelay(browserWs, req, { apiKey = OPENAI_API_KEY, model = REALTIME_MODEL } = {}) {
  if (!req.url) {
    console.log("No URL provided, closing connection.");
    browserWs.close();
    return;
  }

  const url = new URL(req.url, `https://${req.headers.host}`);
  const pathname = url.pathname;
  const rawServerEvents = url.searchParams.get("raw") === "1";

  if (pathname !== "/") {
    console.log(`Invalid pathname: "${pathname}"`);
    browserWs.close();
    return;
  }

  const messageQueue = [];
  writeBeacon({ source: "relay", event: "browser_ws_connected", url: req.url, userAgent: req.headers["user-agent"] });
  const openaiWs = new WebSocket(buildRealtimeUrl(model), {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });

  openaiWs.on("open", () => {
    writeBeacon({ source: "relay", event: "openai_ws_open", model });
    console.log(`Connected to OpenAI Realtime successfully!`);
    while (messageQueue.length && openaiWs.readyState === WebSocket.OPEN) {
      relayClientEventToOpenAI(openaiWs, messageQueue.shift());
    }
  });

  openaiWs.on("message", (data) => {
    relayServerEventToClient(browserWs, data.toString(), { raw: rawServerEvents });
  });

  openaiWs.on("error", (error) => {
    writeBeacon({ source: "relay", event: "openai_ws_error", message: error.message });
    console.error(`OpenAI Realtime websocket error: ${error.message}`);
    if (browserWs.readyState === WebSocket.OPEN) browserWs.close();
  });

  openaiWs.on("close", (code, reason) => {
    writeBeacon({ source: "relay", event: "openai_ws_close", code, reason: reason.toString() });
    console.log(`OpenAI Realtime websocket closed: ${code} ${reason.toString()}`.trim());
    if (browserWs.readyState === WebSocket.OPEN) browserWs.close();
  });

  browserWs.on("message", (data) => {
    const eventText = data.toString();
    try {
      const parsed = JSON.parse(eventText);
      if (parsed.type === "dora.browser_beacon") {
        writeBeacon({ source: "browser_ws", event: "browser_beacon", ...parsed.beacon });
        return;
      }
    } catch {
      // Non-JSON messages are handled by the normal relay path below.
    }
    if (openaiWs.readyState !== WebSocket.OPEN) {
      messageQueue.push(eventText);
      return;
    }
    relayClientEventToOpenAI(openaiWs, eventText);
  });

  browserWs.on("close", () => {
    writeBeacon({ source: "relay", event: "browser_ws_close" });
    if (openaiWs.readyState === WebSocket.OPEN || openaiWs.readyState === WebSocket.CONNECTING) {
      openaiWs.close();
    }
  });

  console.log(`Connecting to OpenAI Realtime model: ${model}`);
}

export function startServer({ port = Number(process.env.PORT || 3000), apiKey = OPENAI_API_KEY, model = REALTIME_MODEL } = {}) {
  if (!apiKey) {
    console.error(
      `Environment variable "OPENAI_API_KEY" is required.\n` +
        `Please set it in your .env file.`
    );
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/beacon")) {
      void handleBeaconRequest(req, res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "dora-realtime-relay", beaconLogFile: BEACON_LOG_FILE }));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws, req) => attachRelay(ws, req, { apiKey, model }));
  server.listen(port);
  console.log(`Websocket server listening on port ${port}`);
  console.log(`Configured OpenAI Realtime model: ${model}`);
  console.log(`Beacon log file: ${BEACON_LOG_FILE}`);
  return { server, wss };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startServer();
}
