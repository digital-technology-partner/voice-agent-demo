import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDoraAssessmentFlow,
  DORA_ASSESSMENT_QUESTIONS,
  DORA_GOODBYE_GRACE_MS,
  DORA_GOODBYE_TIMEOUT_MS,
  isParticipantGoodbye,
} from './dora-assessment-flow.js';

test('starts with the required transparent opening and exact first question', () => {
  const flow = createDoraAssessmentFlow({ runId: 'flow-start', now: () => 1_000 });
  const turn = flow.start();

  assert.equal(turn.type, 'assistant_turn');
  assert.equal(turn.questionIndex, 1);
  assert.match(turn.text, /I'm Dora, an AI assistant from Digital Technology Partner/i);
  assert.match(turn.text, /short informal assessment/i);
  assert.match(turn.text, /no right or wrong answers/i);
  assert.equal(turn.text.endsWith(DORA_ASSESSMENT_QUESTIONS[0]), true);
});

test('does not advance from Q1 until the first assistant audio has finished', () => {
  const flow = createDoraAssessmentFlow({ runId: 'audio-gate', now: () => 1_000 });
  flow.start();

  const result = flow.recordUserTranscript('I use ChatGPT every day for drafting.');

  assert.equal(result.type, 'suppressed');
  assert.equal(result.reason, 'assistant_audio_not_finished');
  assert.equal(flow.snapshot().questionIndex, 1);
});

test('asks the three required questions in order after completed user transcripts', () => {
  const flow = createDoraAssessmentFlow({ runId: 'ordered-flow', now: () => 1_000 });
  flow.start();
  flow.markAssistantAudioFinished();

  const q2 = flow.recordUserTranscript('I use ChatGPT daily for drafts, research and checking ideas.');
  assert.equal(q2.type, 'assistant_turn');
  assert.equal(q2.questionIndex, 2);
  assert.equal(q2.text, DORA_ASSESSMENT_QUESTIONS[1]);
  flow.markAssistantAudioFinished();

  const q3 = flow.recordUserTranscript('It helps me move faster, but it can be vague when context is thin.');
  assert.equal(q3.type, 'assistant_turn');
  assert.equal(q3.questionIndex, 3);
  assert.equal(q3.text, DORA_ASSESSMENT_QUESTIONS[2]);
  flow.markAssistantAudioFinished();

  const close = flow.recordUserTranscript('I am optimistic about productivity, but governance and trust need care.');
  assert.equal(close.type, 'assistant_turn');
  assert.equal(close.phase, 'closing_addition_prompt');
  assert.match(close.text, /anything else you'd like to add/i);
});

test('permits at most one short follow-up for a very brief answer', () => {
  const flow = createDoraAssessmentFlow({ runId: 'brief-answer', now: () => 1_000 });
  flow.start();
  flow.markAssistantAudioFinished();

  const followUp = flow.recordUserTranscript('Sometimes.');
  assert.equal(followUp.type, 'assistant_turn');
  assert.equal(followUp.phase, 'follow_up');
  assert.equal(followUp.questionIndex, 1);
  flow.markAssistantAudioFinished();

  const q2 = flow.recordUserTranscript('Mostly for summarising notes and exploring ideas.');
  assert.equal(q2.type, 'assistant_turn');
  assert.equal(q2.questionIndex, 2);
  assert.equal(q2.text, DORA_ASSESSMENT_QUESTIONS[1]);
});

test('captures the closing addition, says goodbye, then waits for participant goodbye or timeout plus grace', () => {
  let now = 10_000;
  const flow = createDoraAssessmentFlow({ runId: 'close-flow', now: () => now });
  flow.start();
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('I use AI for writing and research.');
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('It helps with speed, but hallucinations are frustrating.');
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('I am optimistic, but careful about data and change management.');
  flow.markAssistantAudioFinished();

  const goodbye = flow.recordUserTranscript('No, that covers everything.');
  assert.equal(goodbye.type, 'assistant_turn');
  assert.equal(goodbye.phase, 'goodbye');
  assert.match(goodbye.text, /Thanks Steve/i);
  flow.markAssistantAudioFinished();

  const notYet = flow.checkGoodbyeTimeout();
  assert.equal(notYet.type, 'waiting');

  const completion = flow.recordUserTranscript('Cheers Dora, goodbye.');
  assert.equal(completion.type, 'normal_completion_ready');
  assert.equal(completion.goodbyeGraceMs, DORA_GOODBYE_GRACE_MS);
  assert.equal(completion.leaveAfterMs, DORA_GOODBYE_GRACE_MS);
});

test('times out politely if the participant does not say goodbye', () => {
  let now = 20_000;
  const flow = createDoraAssessmentFlow({ runId: 'goodbye-timeout', now: () => now });
  flow.start();
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('I use AI for drafting and research.');
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('Speed helps, but reliability can fall short.');
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('I am optimistic, with concerns about governance.');
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('Nothing else to add.');
  flow.markAssistantAudioFinished();

  now += DORA_GOODBYE_TIMEOUT_MS - 1;
  assert.equal(flow.checkGoodbyeTimeout().type, 'waiting');

  now += 1;
  const completion = flow.checkGoodbyeTimeout();
  assert.equal(completion.type, 'normal_completion_ready');
  assert.equal(completion.reason, 'goodbye_timeout');
  assert.equal(completion.goodbyeTimeoutMs, DORA_GOODBYE_TIMEOUT_MS);
  assert.equal(completion.goodbyeGraceMs, DORA_GOODBYE_GRACE_MS);
});

test('records redacted transcript turns with timestamps and question indexes', () => {
  const flow = createDoraAssessmentFlow({
    runId: 'transcript-redaction',
    now: () => 30_000,
  });
  flow.start();
  flow.markAssistantAudioFinished();
  flow.recordUserTranscript('Here is a secret https://teams.microsoft.com/meet/123?p=abc and Bearer abc.def');

  const transcript = flow.serialiseTranscript();
  assert.equal(transcript.runId, 'transcript-redaction');
  assert.equal(transcript.turns[0].role, 'assistant');
  assert.equal(transcript.turns[0].questionIndex, 1);
  assert.equal(transcript.turns[1].role, 'user');
  assert.equal(transcript.turns[1].questionIndex, 1);
  assert.doesNotMatch(JSON.stringify(transcript), /teams\.microsoft\.com\/meet\/123/);
  assert.doesNotMatch(JSON.stringify(transcript), /Bearer abc\.def/);
});

test('detects common participant goodbye phrases tolerantly', () => {
  for (const phrase of ['bye', 'goodbye', 'cheers', 'see you', 'see you later', 'take care', 'thanks', 'all the best']) {
    assert.equal(isParticipantGoodbye(`Okay ${phrase}!`), true);
  }
  assert.equal(isParticipantGoodbye('I think we should keep going.'), false);
});
