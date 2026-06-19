# What Future Us Needs To Know

## Project Knowledge Capture & Technical Retrospective

**Project:** Dora live Microsoft Teams voice-agent proof using Recall.ai Output Media and OpenAI Realtime  
**Repository:** `recall-voice-agent-demo`  
**Branch at capture:** `first-working-test`  
**Milestone commit:** `9c5bd70`, `first working test`  
**Capture date:** 2026-06-19 10:09 BST  
**Status:** Milestone reached for backend, OpenAI Realtime connectivity, browser audio event generation, beacon logging, and repeatable local build/test. Full Teams-audible proof is not yet complete because Steve reported he could hear nothing in the live meeting.

---

## Executive Summary

This milestone converted the original Recall.ai demo into a Dora-specific live voice-agent proof for Microsoft Teams. The key technical move was away from relying on the OpenAI beta client end-to-end and towards a controlled relay that speaks directly to the OpenAI GA Realtime WebSocket, normalises older browser-client event shapes where needed, and captures browser-side beacons as evidence.

The strongest proven result is that the relay can connect to OpenAI Realtime, receive `response.output_audio.delta` events, forward them to the browser, decode PCM16 audio in the browser, and start playback sources. The live raw GA audio run logged `12` audio deltas and `12` started browser audio sources with `AudioContext` running. Node server tests pass and the React client builds.

The important caveat is brutal but useful: browser-side audio evidence is not the same as meeting-audible audio. In the latest live run Steve said he could hear nothing. That means the next milestone is not more Realtime API plumbing. It is proving, with Recall.ai and Teams behaviour specifically, that audio produced inside the Output Media webpage is actually transmitted into the Teams meeting in a way participants can hear.

---

## Project Timeline

### Starting point, upstream Recall.ai demo

The repository began as Recall.ai's real-time voice agent demo. The original README describes a React frontend, a Node or Python server, Recall.ai Output Media, OpenAI Realtime, and a hosted demo page pattern using a `?wss=` relay URL.

Key inherited assumptions:

- The webpage shown by Recall Output Media can connect to a backend relay.
- The backend relay connects to OpenAI Realtime.
- The browser page handles microphone input and agent audio output.
- The bot joins a meeting using Recall.ai Output Media.

### Phase 1, local and tunnelled infrastructure

The project was run locally with separate backend and frontend surfaces, exposed through quick Cloudflare tunnels for live Recall/Teams testing.

Evidence captured in `tmp-live-proof-state-20260618.json`:

- Backend local WebSocket: `ws://127.0.0.1:3000/`
- Backend public WSS at that time: `wss://cowboy-subdivision-northern-discrete.trycloudflare.com`
- Frontend local HTTP: `http://127.0.0.1:4174/`
- Frontend public HTTPS at that time: `https://got-java-suse-thomson.trycloudflare.com`
- Verification recorded: backend reached `session.created` with `gpt-realtime-mini`; frontend returned HTTP 200 and the expected page title.

### Phase 2, OpenAI GA Realtime compatibility

The Node relay was changed to connect directly to:

```text
wss://api.openai.com/v1/realtime?model=gpt-realtime-mini
```

The relay added translation between older beta-style client events and the GA Realtime API shape:

- `voice` moved under `session.audio.output.voice`
- `input_audio_format` and `output_audio_format` converted to `audio/pcm` format objects
- `turn_detection` moved under `session.audio.input.turn_detection`
- `input_audio_transcription` moved under `session.audio.input.transcription`
- unsupported fields such as `temperature` and `max_response_output_tokens` removed
- mixed `['text', 'audio']` output requests forced to audio-only for `gpt-realtime-mini`

Server events were also normalised back for the beta browser client where needed:

- `response.output_audio.delta` to `response.audio.delta`
- `response.output_audio.done` to `response.audio.done`
- `response.output_audio_transcript.delta` to `response.audio_transcript.delta`
- `conversation.item.added` to `conversation.item.created`

### Phase 3, instrumentation and proof beacons

The relay gained a beacon log path controlled by `DORA_BEACON_LOG_FILE`. Browser and relay evidence is written as JSONL so future testing has a trail rather than a vibe.

Evidence sources include:

- `/tmp/dora-live-raw-ga-audio.jsonl`
- `tmp/instrumented-beacons-20260618.jsonl`
- `tmp/instrumented-beacons-ws-20260618.jsonl`

The raw GA audio page added explicit beacons for:

- page load
- WebSocket connection
- AudioContext state and resume attempts
- audio deltas received
- `AudioBufferSourceNode` starts
- microphone chunks, where available
- playback errors
- server errors
- periodic count snapshots

### Phase 4, raw GA audio proof page

A standalone diagnostic page was added at:

```text
client/public/raw-ga-audio.html
```

This removed the React app, the OpenAI beta browser client, and `WavStreamPlayer` from the proof path. It uses:

```text
raw WebSocket → base64 PCM16 → Float32 → AudioBufferSourceNode
```

The goal was to isolate whether OpenAI audio deltas were real and playable in a browser. That worked at the browser-event level.

### Phase 5, latest live Teams attempt

Latest live endpoints surfaced during the run:

- Relay tunnel: `https://protest-div-aberdeen-breakdown.trycloudflare.com`
- Raw page tunnel: `https://fighter-otherwise-rent-deborah.trycloudflare.com/raw-ga-audio.html`
- Bot ID: `bb048048-6e68-4a4b-9310-97c3527e76da`

Beacon evidence from `/tmp/dora-live-raw-ga-audio.jsonl`:

- `wss_connected`: present
- `openai_ws_open`: present
- `ctx_resume`: present
- `ctxState`: `running`
- `response.output_audio.delta`: `12`
- `source_started`: `12`
- `playback_error`: none observed in the inspected counts
- `server_error`: none observed in the inspected counts

Human outcome:

- Steve reported: "i can haer nothing"

Conclusion:

- OpenAI generated audio.
- The browser decoded and scheduled playback sources.
- The Teams participant did not hear it.
- The remaining failure is likely at the Recall Output Media to Teams audio path, browser audio capture policy, media routing, gain/volume, or meeting-provider behaviour, not at OpenAI text/audio generation alone.

---

## Architecture Overview

### Current moving parts

1. **Microsoft Teams meeting**
   - Human participant joins normally.
   - Recall bot joins the meeting.
   - The desired outcome is that participants hear Dora speak and Dora hears participant responses.

2. **Recall.ai bot**
   - Created through Recall.ai API.
   - Uses Output Media with a webpage as the bot's meeting media surface.
   - For Teams, the `web_4_core` variant is the working direction captured in this milestone.

3. **Output Media webpage**
   - Either the React client or the raw diagnostic page.
   - Connects to the relay through a public `wss://` URL supplied as the `?wss=` parameter.
   - Produces audio locally in the browser context.
   - In the diagnostic page, sends browser beacons to the server for evidence.

4. **Node relay**
   - Runs from `node-server/index.js`.
   - Accepts browser WebSocket connections.
   - Connects server-side to OpenAI Realtime GA.
   - Translates session and response event shapes.
   - Logs relay and browser beacon evidence.

5. **OpenAI Realtime API**
   - Model default: `gpt-realtime-mini`.
   - WebSocket endpoint: `wss://api.openai.com/v1/realtime`.
   - Used for Dora's generated voice output and, where microphone capture works, input processing.

6. **Cloudflare quick tunnels**
   - Used to expose local frontend/backend during live tests.
   - Useful for fast experimentation.
   - Not production infrastructure.

### Simplified flow

```text
Steve in Teams
  ⇅
Microsoft Teams meeting
  ⇅
Recall.ai bot with Output Media webpage
  ⇅
Browser page running Dora audio client
  ⇅ wss:// public relay tunnel
Node relay
  ⇅ wss://api.openai.com/v1/realtime?model=gpt-realtime-mini
OpenAI Realtime
```

### Evidence flow

```text
Browser page beacons
  → relay /beacon endpoint or dora.browser_beacon WebSocket messages
  → JSONL evidence log
  → manual inspection of counts, errors, AudioContext state, deltas, source starts
```

---

## Key Technical Decisions

### Decision 1, use OpenAI GA Realtime directly on the server

**Decision:** Connect the relay directly to `wss://api.openai.com/v1/realtime` rather than relying on the deprecated beta server client.

**Why:** The beta package shape no longer matched the current GA Realtime API. Direct WebSocket access made the request and event shapes visible and testable.

**Impact:** This made server behaviour easier to reason about and allowed unit tests around event normalisation.

**Evidence:** `node-server/index.js`, tests in `node-server/index.test.js`.

### Decision 2, default to `gpt-realtime-mini`

**Decision:** Default `OPENAI_REALTIME_MODEL` to `gpt-realtime-mini`.

**Why:** This was the verified model for the live proof path.

**Impact:** Reduced model ambiguity and made failures less likely to be caused by unsupported model names.

**Evidence:** `getRealtimeModel()` in `node-server/index.js`; test `defaults to the verified mini GA realtime model`.

### Decision 3, normalise beta browser events to GA session shape

**Decision:** Keep the existing browser client route alive by translating its older event fields into GA Realtime-compatible fields.

**Why:** Rewriting the whole browser client first would have mixed too many unknowns. Translation made the current stack testable while isolating API-shape problems.

**Impact:** The relay can accept older browser-client session updates while sending valid GA messages upstream.

**Evidence:** `normalizeClientEventForGa()` and related tests.

### Decision 4, normalise GA server events back to browser-compatible names

**Decision:** Translate GA audio event names back for the beta browser client path.

**Why:** The existing React client expects older event names such as `response.audio.delta`.

**Impact:** Preserved compatibility with the React proof while the backend moved to GA.

**Evidence:** `normalizeServerEventForBeta()` and tests around audio delta forwarding.

### Decision 5, build a raw diagnostic page outside React

**Decision:** Add `client/public/raw-ga-audio.html` as a minimal proof page.

**Why:** The React app, OpenAI beta browser client, and WavStreamPlayer introduced too many possible failure points. The raw page proves the simplest audio path first.

**Impact:** Confirmed that OpenAI audio deltas can be received, decoded, and scheduled for playback in a browser context.

**Limit:** It still does not prove Teams participants can hear the output through Recall Output Media.

### Decision 6, use JSONL beacons as the proof format

**Decision:** Log browser and relay evidence as append-only JSONL.

**Why:** Live media debugging is otherwise full of false positives. JSONL gives a searchable event trail.

**Impact:** We can separate connection success, audio-generation success, browser-playback scheduling, and human audibility.

### Decision 7, use quick tunnels for milestone testing only

**Decision:** Use `cloudflared tunnel --url ... --no-autoupdate` for live tests.

**Why:** It was the fastest way to expose the local relay and page to Recall.

**Impact:** Good for proof. Bad for repeatability and production.

---

## Things We Know Now That We Wish We’d Known At The Start

| Area | What We Know Now | Impact |
| --- | --- | --- |
| OpenAI Realtime API | The GA API shape is materially different from the older beta client shape. | Budget time for event-shape translation or replace the beta client entirely. |
| Audio Output Proof | Receiving `response.output_audio.delta` does not prove the meeting participant hears Dora. | Separate API audio proof from Teams-audible proof in every test plan. |
| Browser Playback | `AudioBufferSourceNode` gives a clearer diagnostic path than WavStreamPlayer when debugging raw PCM playback. | Use raw PCM playback first, then reintroduce higher-level clients only after proof. |
| Teams and Recall Output Media | Browser audio scheduled inside the Output Media page may not automatically become participant-audible in Teams. | Treat Recall Output Media audio routing as its own unknown, not as a solved assumption. |
| Instrumentation | Beacons are not optional. Without them, every live test turns into guesswork. | Add evidence logging before live meetings, not after the first failure. |
| Model Behaviour | `gpt-realtime-mini` rejects some mixed output modality patterns and wants audio-only for this use case. | Force `output_modalities: ['audio']` for the Dora voice proof. |
| Session Config | Fields like `temperature`, `max_response_output_tokens`, legacy audio format strings, and legacy turn detection placement can break GA requests. | Keep a normalisation layer or move the client fully to GA-native messages. |
| Mic Capture | Browser microphone capture and Recall/Teams meeting audio capture are different questions. | Prove Dora can hear Steve separately from proving Steve can hear Dora. |
| Tunnels | Quick Cloudflare tunnel URLs are disposable and hard to compare between runs. | Record every live endpoint, bot ID, run ID, and log file path. |
| Human Acceptance | A green log is not acceptance. Steve hearing nothing beats every internal success signal. | Put human-observable outcome in the test result, not just technical counters. |

---

## What Worked Well

### The direct GA relay approach worked

The backend can connect to OpenAI Realtime GA and receive session/audio events. The server-side tests confirm the model URL, event translation, and safe forwarding behaviour.

### The event normalisation layer paid for itself

Normalising old browser events into GA-compatible events avoided a full rewrite while still allowing the backend to use the current API.

### The raw diagnostic page was the right debugging move

`raw-ga-audio.html` removed React, beta client state, and WavStreamPlayer from the path. That made the audio path inspectable:

```text
WebSocket message → JSON parse → PCM16 decode → Float32 conversion → browser source start
```

### Beacon logging made the failure more precise

The latest raw run gave evidence that:

- the page connected to the relay
- the relay connected to OpenAI
- OpenAI sent audio deltas
- the browser AudioContext was running
- the browser scheduled playback sources
- no inspected playback or server error was logged

Without beacons, Steve hearing nothing would have been much harder to diagnose.

### The repo now has meaningful tests

`node-server/index.test.js` covers the risky translation layer. Current test result:

```text
# tests 11
# pass 11
# fail 0
```

### The client still builds

Current client build result:

```text
✓ 47 modules transformed
✓ built in 266ms
```

---

## Challenges & Mistakes

### Mistake 1, treating browser playback as close to meeting playback

The biggest wrong assumption was that if the browser produced audio in the Output Media page, Teams participants would hear it. The latest test disproved that assumption in practice.

### Mistake 2, too many moving parts in early tests

Initial tests involved Recall, Teams, React, the beta client, WavStreamPlayer, OpenAI Realtime, tunnels, and browser media policies all at once. That made each failure ambiguous.

### Mistake 3, relying on inherited demo assumptions

The upstream demo explains the broad pattern but does not prove the current GA Realtime API shape, the current Teams behaviour, or the current Recall Output Media audio path for Dora's use case.

### Mistake 4, live-test evidence arrived after some confusion

Instrumentation should have been the first serious milestone. In live media systems, logging after a failure is late.

### Mistake 5, quick tunnels create operational noise

Quick tunnels are useful, but every run produces new URLs. That increases the chance that the wrong frontend, relay, or bot config is being tested.

### Mistake 6, the React and raw paths can diverge

The React client and raw page now prove different things. Future developers must know which path they are testing:

- React path: closer to intended app shape, more moving parts.
- Raw page: better diagnostic path, less product-like.

---

## Bear Traps & Warnings

### Bear trap 1, do not call this production-ready

This is not production-ready. It is not even fully demo-ready until a human in Teams can hear Dora reliably and Dora can hear the human reliably.

### Bear trap 2, a `source_started` beacon is not proof of audible Teams output

`source_started` means the browser scheduled an audio source. It does not mean Recall captured it, Teams transmitted it, or Steve heard it.

### Bear trap 3, do not trust old OpenAI beta examples as current API truth

The package `@openai/realtime-api-beta` remains in dependencies, but the server no longer imports it. The GA API field shape is different. Check current docs before changing fields.

### Bear trap 4, mixed text and audio modalities can break `gpt-realtime-mini`

The relay intentionally forces audio-only output for this proof. Do not casually remove that without testing.

### Bear trap 5, Teams provider behaviour matters

Recall provider variants, Teams client behaviour, and browser media capture rules are not generic web app behaviour. Test in Teams, not just in a local browser tab.

### Bear trap 6, quick tunnel URLs expire and are not evidence by themselves

Always record:

- relay URL
- page URL
- Recall bot ID
- run ID
- beacon log path
- exact meeting provider
- human audible result

### Bear trap 7, do not expose keys client-side

OpenAI and Recall credentials must stay server-side or in environment variables. Do not put them in the React app or static HTML.

### Bear trap 8, `.env` is present locally

`node-server/.env` exists locally. Do not commit it. Do not copy secrets into docs, logs, screenshots, or chat.

### Bear trap 9, dependencies still include the OpenAI beta package

Both client and server package files still list `@openai/realtime-api-beta`. This is historically useful for the React client but confusing for the server. Future cleanup should make this explicit.

### Bear trap 10, microphone capture is not guaranteed inside Output Media

`getUserMedia()` can fail or behave differently in bot-controlled browser contexts. The React client continues output-only if mic capture fails. The raw page logs mic capture failures but the last inspected raw run showed no mic chunks in the notable count summary.

### Bear trap 11, high confidence logs can still hide low-volume audio

The raw page applies a gain parameter, default `2` after Steve's live-test correction on 2026-06-19 Phase 3 closeout retest. Gain `3` was audible but too loud; gain `2` was accepted. Earlier notes/code drifted to `4`; do not revert without a fresh live audibility decision. Low peak chunks or Teams mixing behaviour may still produce inaudible output.

### Bear trap 12, do not confuse Recall Output Media with Recall input audio capture

Output Media is about what the bot sends into the meeting. Dora hearing Steve may need a different Recall capability or explicit meeting audio stream route. Confirm with Recall.ai MCP/docs before building assumptions into code.

---

## Technical Debt Register

| ID | Debt | Current Impact | Risk | Recommended Action |
| --- | --- | --- | --- | --- |
| TD-001 | Server package still depends on `@openai/realtime-api-beta` even though server no longer imports it. | Confuses future maintainers. | Medium | Remove from server dependencies if tests pass without it. Keep only in client if still needed. |
| TD-002 | React client still uses `@openai/realtime-api-beta` and WavStreamPlayer path. | More complex than raw GA path. | Medium | Either migrate React client to GA-native WebSocket logic or mark it as legacy/diagnostic. |
| TD-003 | No production deployment configuration. | Tests depend on local machine and quick tunnels. | High | Add a repeatable deployment target for relay and static page. |
| TD-004 | No durable live-test harness for Recall bot creation. | Live tests are manual and easy to misconfigure. | High | Add scripted runbook or CLI that records bot ID, URLs, run ID, and evidence path. |
| TD-005 | No automated Teams-audibility assertion. | Human feedback is required for the key acceptance criterion. | High | Build a live acceptance protocol, potentially with a second recorder or meeting artefact. |
| TD-006 | Browser beacon logs are local files with manual analysis. | Evidence can be missed or overwritten. | Medium | Add summariser script for JSONL logs and standard test-result output. |
| TD-007 | Raw page is not integrated into README/runbook. | Future team may not know it exists or why. | Medium | Document raw diagnostic path and when to use it. |
| TD-008 | Recall.ai API behaviour must be checked against MCP/docs, not repo assumptions. | Risk of stale request fields or provider options. | High | Install/use Recall.ai MCP before changes to Recall bot config. |
| TD-009 | Security hardening is incomplete. | Current relay is suitable for tests, not public service. | High | Add auth/origin restrictions, webhook verification where relevant, logging hygiene, timeout controls. |
| TD-010 | No clear separation of diagnostic artefacts from product artefacts. | Repo can become confusing. | Low | Create `docs/`, `scripts/`, and `diagnostics/` structure. |
| TD-011 | No CI workflow recorded in this repo. | Build/test can regress unnoticed. | Medium | Add GitHub Actions for server tests and client build. |
| TD-012 | Python server path remains from upstream. | May be stale relative to Node path. | Low | Mark Python path as upstream reference or bring it to parity. |

---

## Key Findings & Insights

### Finding 1, OpenAI audio generation is working

The latest raw run recorded `12` `response.output_audio.delta` events. This means the OpenAI Realtime side generated audio data.

### Finding 2, browser PCM playback scheduling is working

The latest raw run recorded `12` `source_started` events and `AudioContext` state `running`. That means the browser decoded and scheduled audio buffers.

### Finding 3, Teams audibility is not working yet

Steve could not hear the audio in the live meeting. This is the most important acceptance signal.

### Finding 4, the failure boundary is now narrower

The evidence points away from "OpenAI did not produce audio" and towards one or more of:

- Recall Output Media not transmitting browser-generated audio into Teams
- Teams not treating the Output Media page audio as bot microphone/audio output
- browser autoplay or audio policy quirks inside Recall's controlled browser
- audio device/output routing inside the bot environment
- volume/gain/mixing issue
- incorrect Recall bot media config for audio output
- Teams provider variant limitation or configuration issue

### Finding 5, tests are now meaningful but insufficient

Unit tests prove event-shape handling. They do not prove Recall or Teams media behaviour.

### Finding 6, raw diagnostic pages are valuable

For real-time media, a deliberately ugly diagnostic page is often more useful than a polished app. Keep it.

### Finding 7, future work must use Recall.ai MCP/docs for Recall-specific behaviour

The repo-level `AGENTS.md` is explicit: use Recall.ai MCP before working on Recall API fields, events, request fields, response fields, SDK behaviour, or implementation patterns. Local examples may be stale.

---

## Reusable Assets

### Code assets

- `node-server/index.js`
  - GA Realtime relay.
  - Session/event normalisation.
  - Beacon endpoint.
  - JSONL logging.

- `node-server/index.test.js`
  - Regression tests for model selection, Realtime URL, deprecated server import avoidance, event normalisation, and forwarding behaviour.

- `client/public/raw-ga-audio.html`
  - Minimal browser proof for raw GA audio deltas.
  - Useful for isolating browser playback from React and beta client complexity.

- `client/src/App.tsx`
  - React proof path with selectable playback mode and browser beacons.

- `client/src/conversation_config.ts`
  - Dora prompt and three-question assessment script.

### Evidence assets

- `/tmp/dora-live-raw-ga-audio.jsonl`
  - Latest raw live test evidence.

- `tmp/instrumented-beacons-20260618.jsonl`
  - Earlier relay/browser beacon evidence.

- `tmp/instrumented-beacons-ws-20260618.jsonl`
  - Earlier WebSocket beacon evidence.

- `tmp-live-proof-state-20260618.json`
  - Prior tunnel and process state snapshot.

### Operational assets

- Cloudflare tunnel command pattern:

```sh
cloudflared tunnel --url http://127.0.0.1:<PORT> --no-autoupdate
```

- Server test command:

```sh
cd node-server && npm test
```

- Client build command:

```sh
cd client && npm run build
```

---

## Future Recommendations

### Recommendation 1, prove Recall Output Media audio routing next

Do not spend the next slice polishing the React UI. The next slice should answer one question:

> Can audio generated inside the Recall Output Media webpage be heard by a human Teams participant?

Suggested tests:

1. Use a simple static tone page, not OpenAI.
2. Emit a loud repeating tone or spoken browser `AudioBufferSourceNode` sample.
3. Join Teams with Recall bot.
4. Confirm whether the human hears it.
5. Record evidence and meeting artefacts if available.

If a static tone cannot be heard, OpenAI is irrelevant to the next fix.

### Recommendation 2, ask Recall.ai docs/MCP the exact Output Media audio behaviour

Before changing the bot config, verify:

- whether Output Media webpage audio is expected to be transmitted as bot audio in Teams
- whether extra config is needed for audio output
- whether provider variants affect audio capture/transmission
- whether Teams supports webpage-generated audio via Output Media in the current API
- whether `include_bot_in_recording.audio` helps evidence, output, or only recording

### Recommendation 3, create a formal live-test runbook

Every live test should capture:

- date/time
- branch and commit
- exact server command
- exact frontend command
- relay tunnel URL
- frontend tunnel URL
- Recall bot ID
- meeting provider
- bot config JSON, with secrets removed
- beacon log path
- expected human outcome
- actual human outcome
- pass/fail decision

### Recommendation 4, split product proof from diagnostic proof

Maintain two pages:

- Product/prototype page: user-facing Dora experience.
- Diagnostic page: raw audio/tone/beacon proof.

Do not merge them prematurely.

### Recommendation 5, add CI before further refactoring

Add CI for:

- `cd node-server && npm test`
- `cd client && npm run build`

This is small but protects the fragile event-translation layer.

### Recommendation 6, remove or quarantine stale upstream paths

The Python server and beta client dependencies should be labelled clearly. Either keep them as upstream references or update them. Do not leave future developers guessing which path is canonical.

### Recommendation 7, create a durable deployment target

Move beyond quick tunnels once the audio route is confirmed. A stable deployment will remove one major source of run-to-run variance.

### Recommendation 8, treat Dora as a production media product, not a chatbot

Production readiness will require:

- media-route proof
- latency checks
- interruption handling
- failure-state UI/logging
- privacy and data retention decisions
- credential handling
- operational runbook
- meeting artefact policy
- client/candidate disclosure wording if used externally

---

## New Team Member Onboarding

### What this project is

Dora is a proof that a voice agent can join a Microsoft Teams meeting through Recall.ai and conduct a short spoken assessment using OpenAI Realtime.

The project is currently a technical proof, not a finished product. The immediate blocker is not whether OpenAI can generate audio. It can. The blocker is whether that generated browser audio is audible to Teams participants through Recall Output Media.

### What to read first

1. This document.
2. `README.md`, to understand the upstream demo pattern.
3. `AGENTS.md`, especially the Recall.ai MCP requirement.
4. `node-server/index.js`, especially normalisation functions.
5. `node-server/index.test.js`, to understand what is protected.
6. `client/public/raw-ga-audio.html`, to understand the current diagnostic path.
7. `client/src/conversation_config.ts`, to understand Dora's script.

### How to set up locally

Install dependencies:

```sh
cd client
npm install

cd ../node-server
npm install
```

Create environment files from examples and set required secrets locally. Do not commit secrets.

Run server tests:

```sh
cd node-server
npm test
```

Build client:

```sh
cd client
npm run build
```

Run the Node relay locally:

```sh
cd node-server
PORT=3008 DORA_BEACON_LOG_FILE=/tmp/dora-live-raw-ga-audio.jsonl node index.js
```

Expose it for Recall tests:

```sh
cloudflared tunnel --url http://127.0.0.1:3008 --no-autoupdate
```

Serve the client or diagnostic page locally and expose it through a second tunnel.

### How to think about failures

Use this order:

1. Did the page load?
2. Did the page connect to the relay?
3. Did the relay connect to OpenAI?
4. Did OpenAI send audio deltas?
5. Did the browser decode and schedule audio sources?
6. Did Recall transmit that browser audio into Teams?
7. Did the human hear it?
8. Did Dora capture and respond to the human?

Do not skip from step 4 to step 7.

### What not to do

- Do not declare success from logs alone.
- Do not remove the raw diagnostic page.
- Do not hard-code API keys.
- Do not rely on stale Recall examples without checking current Recall.ai MCP/docs.
- Do not assume quick tunnel URLs still work after the run.
- Do not confuse the React app path with the raw diagnostic path.

---

## Future Team Onboarding Notes

### Current repo state

- Branch: `first-working-test`
- Commit: `9c5bd70`, `first working test`
- Remote branch verified: `fork/first-working-test`
- Original `origin` was read-only for the DTP account, so milestone work was pushed to the DTP fork.

### Current verification results

Server tests:

```text
node --test index.test.js
11 tests, 11 pass, 0 fail
```

Client build:

```text
tsc -b && vite build
47 modules transformed
built successfully
```

Latest raw live-test beacon result:

```text
wss_connected: yes
openai_ws_open: yes
AudioContext running: yes
response.output_audio.delta: 12
source_started: 12
playback_error: none observed in inspected counts
server_error: none observed in inspected counts
human heard audio in Teams: no, Steve reported he could hear nothing
```

### First task for the next developer

Build a tiny Recall Output Media audio-routing test that does not use OpenAI at all.

Acceptance criterion:

- A human Teams participant hears a known tone or phrase emitted by the Output Media webpage.

Only after that passes should Dora's OpenAI audio path be reintroduced.

### Suggested next branch name

```text
prove-recall-output-media-audio
```

### Suggested first issue title

```text
Prove browser-generated Output Media audio is audible in Teams
```

---

## Reference Library

### Local project files

- `README.md`, upstream Recall.ai real-time voice agent demo instructions.
- `AGENTS.md`, Recall.ai MCP and implementation rules.
- `node-server/index.js`, canonical Node relay implementation for this milestone.
- `node-server/index.test.js`, server regression tests.
- `client/public/raw-ga-audio.html`, raw GA audio diagnostic page.
- `client/public/tone.html`, likely useful for the next audio-routing proof.
- `client/src/App.tsx`, React client path.
- `client/src/conversation_config.ts`, Dora conversation prompt.
- `tmp-live-proof-state-20260618.json`, prior proof state snapshot.
- `tmp/instrumented-beacons-20260618.jsonl`, earlier beacon log.
- `tmp/instrumented-beacons-ws-20260618.jsonl`, earlier WebSocket beacon log.
- `/tmp/dora-live-raw-ga-audio.jsonl`, latest raw live beacon log.

### External references to verify before future changes

Use current sources, not memory, for these:

- Recall.ai Output Media documentation.
- Recall.ai MCP for current API request fields, provider variants, and webhook/event behaviour.
- OpenAI Realtime GA documentation.
- Microsoft Teams behaviour around bot media, browser audio, and meeting participant audibility.
- Cloudflare tunnel behaviour for temporary public URLs.

### Commands used to verify this capture

```sh
git status --short
git log --oneline --decorate --all --max-count=20
cd node-server && npm test
cd client && npm run build
```

Observed result at capture:

- Git working tree was clean before this document was written.
- Milestone commit was present at `HEAD`.
- Server tests passed.
- Client build passed.

---

## Closeout Judgement

This milestone is a real technical step forward. The relay, GA Realtime integration, event normalisation, raw browser audio decoding, and evidence logging are all useful reusable work.

But the product claim is not yet proven. The sentence future us must not lose is:

> Dora can generate and schedule browser audio, but we have not yet proven that a Teams participant can hear that audio through Recall Output Media.

That is the next gate.
