import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildRealtimeUrl, getRealtimeModel, normalizeClientEventForGa, normalizeServerEventForBeta, OPENAI_REALTIME_URL, relayJson, relayServerEventToClient } from './index.js';
import { persistTranscriptBeacon, transcriptPathForRun } from './index.js';

test('defaults to the Phase C pinned realtime model while remaining overrideable pending live verification', () => {
  assert.equal(getRealtimeModel({}), 'gpt-realtime-2');
  assert.equal(getRealtimeModel({ OPENAI_REALTIME_MODEL: 'runtime-verified-model' }), 'runtime-verified-model');
});

test('builds the GA /v1/realtime websocket URL with the selected model', () => {
  assert.equal(
    buildRealtimeUrl('gpt-realtime-2'),
    `${OPENAI_REALTIME_URL}?model=gpt-realtime-2`,
  );
});

test('server no longer imports the deprecated realtime beta client', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /@openai\/realtime-api-beta/);
  assert.match(source, /wss:\/\/api\.openai\.com\/v1\/realtime/);
});

test('normalizes beta-browser session.update events for GA session shape', () => {
  const normalized = JSON.parse(normalizeClientEventForGa(JSON.stringify({
    type: 'session.update',
    session: {
      instructions: 'hello',
      voice: 'alloy',
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      turn_detection: { type: 'server_vad' },
      modalities: ['text', 'audio'],
    },
  })));

  assert.equal(normalized.session.type, 'realtime');
  assert.equal(normalized.session.instructions, 'hello');
  assert.equal(normalized.session.audio.output.voice, 'alloy');
  assert.equal(normalized.session.audio.input.format.type, 'audio/pcm');
  assert.equal(normalized.session.audio.output.format.type, 'audio/pcm');
  assert.equal(normalized.session.audio.input.turn_detection.type, 'server_vad');
  // gpt-realtime-mini rejects combined text+audio output_modalities; the relay
  // intentionally forces audio-only for the Teams voice proof.
  assert.deepEqual(normalized.session.output_modalities, ['audio']);
  assert.equal(Object.hasOwn(normalized.session, 'voice'), false);
  assert.equal(Object.hasOwn(normalized.session, 'turn_detection'), false);
  assert.equal(Object.hasOwn(normalized.session, 'modalities'), false);
});

test('normalizes beta-browser PCM formats with GA sample-rate fields', () => {
  const normalized = JSON.parse(normalizeClientEventForGa(JSON.stringify({
    type: 'session.update',
    session: {
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
    },
  })));

  assert.deepEqual(normalized.session.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  assert.deepEqual(normalized.session.audio.output.format, { type: 'audio/pcm', rate: 24000 });
  assert.equal(Object.hasOwn(normalized.session, 'input_audio_format'), false);
  assert.equal(Object.hasOwn(normalized.session, 'output_audio_format'), false);
});

test('normalizes beta-browser default session fields that GA rejects', () => {
  const normalized = JSON.parse(normalizeClientEventForGa(JSON.stringify({
    type: 'session.update',
    session: {
      modalities: ['text', 'audio'],
      input_audio_transcription: null,
      turn_detection: null,
      temperature: 0.8,
      max_response_output_tokens: 'inf',
    },
  })));

  assert.deepEqual(normalized.session.output_modalities, ['audio']);
  assert.equal(Object.hasOwn(normalized.session, 'input_audio_transcription'), false);
  assert.equal(Object.hasOwn(normalized.session, 'turn_detection'), false);
  assert.equal(Object.hasOwn(normalized.session, 'temperature'), false);
  assert.equal(Object.hasOwn(normalized.session, 'max_response_output_tokens'), false);
});

test('normalizes non-null beta-browser transcription config for GA', () => {
  const normalized = JSON.parse(normalizeClientEventForGa(JSON.stringify({
    type: 'session.update',
    session: {
      input_audio_transcription: { model: 'whisper-1' },
    },
  })));

  assert.equal(normalized.session.audio.input.transcription.model, 'whisper-1');
  assert.equal(Object.hasOwn(normalized.session, 'input_audio_transcription'), false);
});

test('normalizes beta-browser response.create modalities for GA response shape', () => {
  const normalized = JSON.parse(normalizeClientEventForGa(JSON.stringify({
    type: 'response.create',
    response: { modalities: ['text'] },
  })));

  assert.deepEqual(normalized.response.output_modalities, ['text']);
  assert.equal(Object.hasOwn(normalized.response, 'modalities'), false);
});

test('normalizes GA audio delta event names for beta-browser client processing', () => {
  const audioDelta = JSON.parse(normalizeServerEventForBeta(JSON.stringify({
    type: 'response.output_audio.delta',
    delta: 'abc',
  })));
  const transcriptDelta = JSON.parse(normalizeServerEventForBeta(JSON.stringify({
    type: 'response.output_audio_transcript.delta',
    delta: 'hello',
  })));

  assert.equal(audioDelta.type, 'response.audio.delta');
  assert.equal(transcriptDelta.type, 'response.audio_transcript.delta');
});

test('normalizes GA conversation item added events for beta-browser item lookup', () => {
  const normalized = JSON.parse(normalizeServerEventForBeta(JSON.stringify({
    type: 'conversation.item.added',
    item: { id: 'item_1', type: 'message', role: 'assistant', content: [] },
  })));

  assert.equal(normalized.type, 'conversation.item.created');
  assert.equal(normalized.item.id, 'item_1');
});

test('forwards normalized OpenAI audio delta events to the browser websocket', () => {
  const sent = [];
  const browserWs = {
    readyState: 1,
    send: (event) => sent.push(JSON.parse(event)),
  };

  relayServerEventToClient(browserWs, JSON.stringify({
    type: 'response.output_audio.delta',
    item_id: 'item_1',
    content_index: 0,
    delta: 'abc',
  }));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'response.audio.delta');
  assert.equal(sent[0].delta, 'abc');
});

test('relayJson returns false and does not send when browser websocket is not open', () => {
  let sent = false;
  const closedWs = {
    readyState: 3,
    send: () => { sent = true; },
  };

  assert.equal(relayJson(closedWs, JSON.stringify({ type: 'response.audio.delta' }), 'Client'), false);
  assert.equal(sent, false);
});

test('persists transcript beacons into a per-run redacted transcript file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dora-transcript-'));
  try {
    const filePath = persistTranscriptBeacon({
      event: 'transcript_turn',
      runId: 'phase-e-flow',
      turn: {
        role: 'user',
        questionIndex: 1,
        text: 'My Teams URL is https://teams.microsoft.com/meet/123?p=secret and Bearer abc.def',
      },
    }, dir);

    assert.equal(filePath, transcriptPathForRun('phase-e-flow', dir));
    const contents = readFileSync(filePath, 'utf8');
    assert.match(contents, /"event":"transcript_turn"/);
    assert.match(contents, /"questionIndex":1/);
    assert.doesNotMatch(contents, /teams\.microsoft\.com\/meet\/123/);
    assert.doesNotMatch(contents, /Bearer abc\.def/);
    assert.match(contents, /\[REDACTED_TEAMS_URL\]/);
    assert.match(contents, /\[REDACTED_BEARER_TOKEN\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores non-transcript beacons for transcript persistence', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dora-transcript-ignore-'));
  try {
    const filePath = persistTranscriptBeacon({ event: 'raw_counts', runId: 'phase-e-flow' }, dir);
    assert.equal(filePath, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
