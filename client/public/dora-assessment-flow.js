export const DORA_GOODBYE_TIMEOUT_MS = 12_000;
export const DORA_GOODBYE_GRACE_MS = 2_000;

export const DORA_ASSESSMENT_QUESTIONS = [
  "To start, could you walk me through how AI tools fit into your work at the moment, if at all? I'm interested in which tools you use, how often, and what you turn to them for.",
  "Thinking about your experience with AI tools so far, what has genuinely helped, and where have you run into frustrations or found them falling short?",
  "Looking ahead, how do you feel about AI playing a bigger role in how your organisation works? I'd be glad to hear both what you're optimistic about and anything that gives you pause.",
];

const OPENING =
  "Hello Steve. I'm Dora, an AI assistant from Digital Technology Partner. " +
  "This is a short informal assessment, about ten minutes, looking at how AI tools are being used and how they feel across the organisation. " +
  "There are no right or wrong answers, and candid views are welcome. ";

const FOLLOW_UP = "Could you say a little more about that before we move on?";
const ADDITION_PROMPT = "Thanks Steve. Before I wrap up, is there anything else you'd like to add about AI in your work or across the organisation?";
const GOODBYE = "Thanks Steve, that is really helpful. I appreciate your time and your candid answers. Goodbye for now.";

function normaliseText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function wordCount(value) {
  const text = normaliseText(value);
  return text ? text.split(' ').length : 0;
}

export function redactDoraText(value) {
  return normaliseText(value)
    .replace(/https:\/\/teams\.microsoft\.com\/\S+/gi, '[REDACTED_TEAMS_URL]')
    .replace(/https:\/\/[^\s"']*(?:sig|signature|token|X-Amz-Signature|se=|sp=)[^\s"']*/gi, '[REDACTED_SIGNED_URL]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED_BEARER_TOKEN]')
    .replace(/\b(?:RECALL_API_KEY|OPENAI_API_KEY)\s*=\s*\S+/gi, '[REDACTED_API_KEY]')
    .replace(/\bpassword\s*[:=]\s*\S+/gi, 'password=[REDACTED_PASSWORD]');
}

export function isParticipantGoodbye(value) {
  const text = normaliseText(value).toLowerCase();
  return /\b(bye|goodbye|cheers|see you|see you later|take care|thanks|all the best)\b/.test(text);
}

export function createDoraAssessmentFlow({
  runId,
  now = () => Date.now(),
  goodbyeTimeoutMs = DORA_GOODBYE_TIMEOUT_MS,
  goodbyeGraceMs = DORA_GOODBYE_GRACE_MS,
} = {}) {
  if (!runId) throw new Error('runId is required.');

  let state = 'idle';
  let questionIndex = 0;
  let awaitingAudioFinish = false;
  let currentAssistantPhase = 'idle';
  let currentAssistantText = '';
  let goodbyeWaitStartedAt = undefined;
  let completed = false;
  const answers = new Map();
  const followUpsAsked = new Set();
  const turns = [];

  function timestamp() {
    return new Date(now()).toISOString();
  }

  function appendTurn(role, text, phase, index = questionIndex) {
    const turn = {
      runId,
      role,
      phase,
      questionIndex: index || undefined,
      text: redactDoraText(text),
      capturedAt: timestamp(),
    };
    turns.push(turn);
    return turn;
  }

  function assistantTurn(text, phase, index = questionIndex) {
    currentAssistantText = text;
    currentAssistantPhase = phase;
    awaitingAudioFinish = true;
    state = 'assistant_speaking';
    appendTurn('assistant', text, phase, index);
    return {
      type: 'assistant_turn',
      phase,
      questionIndex: index,
      text,
    };
  }

  function nextQuestion(index) {
    questionIndex = index;
    return assistantTurn(DORA_ASSESSMENT_QUESTIONS[index - 1], `question_${index}`, index);
  }

  function readyForUser() {
    return state === 'waiting_for_user' && !awaitingAudioFinish;
  }

  return {
    start() {
      if (state !== 'idle') return { type: 'suppressed', reason: 'already_started' };
      questionIndex = 1;
      return assistantTurn(`${OPENING}${DORA_ASSESSMENT_QUESTIONS[0]}`, 'opening_question_1', 1);
    },

    markAssistantAudioFinished() {
      awaitingAudioFinish = false;
      if (currentAssistantPhase === 'goodbye') {
        state = 'waiting_for_goodbye';
        goodbyeWaitStartedAt = now();
      } else if (!completed) {
        state = 'waiting_for_user';
      }
      return {
        type: 'assistant_audio_finished',
        phase: currentAssistantPhase,
        questionIndex,
        state,
      };
    },

    recordUserTranscript(value) {
      const text = normaliseText(value);
      if (!text) return { type: 'suppressed', reason: 'empty_transcript', questionIndex, state };

      if (state === 'waiting_for_goodbye') {
        appendTurn('user', text, 'participant_goodbye', undefined);
        if (isParticipantGoodbye(text)) {
          completed = true;
          state = 'normal_completion_ready';
          return {
            type: 'normal_completion_ready',
            reason: 'participant_goodbye',
            goodbyeTimeoutMs,
            goodbyeGraceMs,
            leaveAfterMs: goodbyeGraceMs,
          };
        }
        return { type: 'waiting', reason: 'participant_goodbye_not_detected', goodbyeTimeoutMs, goodbyeGraceMs };
      }

      if (!readyForUser()) return { type: 'suppressed', reason: 'assistant_audio_not_finished', questionIndex, state };

      appendTurn('user', text, currentAssistantPhase === 'closing_addition_prompt' ? 'closing_addition' : `answer_${questionIndex}`, questionIndex);

      if (currentAssistantPhase === 'closing_addition_prompt') {
        state = 'processing_user_answer';
        return assistantTurn(GOODBYE, 'goodbye', undefined);
      }

      const existingAnswer = answers.get(questionIndex);
      answers.set(questionIndex, existingAnswer ? `${existingAnswer} ${text}` : text);

      if (wordCount(text) < 5 && !followUpsAsked.has(questionIndex)) {
        followUpsAsked.add(questionIndex);
        return assistantTurn(FOLLOW_UP, 'follow_up', questionIndex);
      }

      if (questionIndex < DORA_ASSESSMENT_QUESTIONS.length) return nextQuestion(questionIndex + 1);
      return assistantTurn(ADDITION_PROMPT, 'closing_addition_prompt', undefined);
    },

    checkGoodbyeTimeout() {
      if (state !== 'waiting_for_goodbye' || goodbyeWaitStartedAt === undefined) {
        return { type: 'waiting', reason: 'not_waiting_for_goodbye' };
      }
      if (now() - goodbyeWaitStartedAt < goodbyeTimeoutMs) {
        return { type: 'waiting', reason: 'goodbye_timeout_not_reached', goodbyeTimeoutMs, goodbyeGraceMs };
      }
      completed = true;
      state = 'normal_completion_ready';
      return {
        type: 'normal_completion_ready',
        reason: 'goodbye_timeout',
        goodbyeTimeoutMs,
        goodbyeGraceMs,
        leaveAfterMs: goodbyeGraceMs,
      };
    },

    serialiseTranscript() {
      return {
        runId,
        status: completed ? 'completed' : state,
        questionCount: DORA_ASSESSMENT_QUESTIONS.length,
        goodbyeTimeoutMs,
        goodbyeGraceMs,
        turns: turns.map(turn => ({ ...turn })),
      };
    },

    snapshot() {
      return {
        runId,
        state,
        questionIndex,
        awaitingAudioFinish,
        currentAssistantPhase,
        completed,
        goodbyeTimeoutMs,
        goodbyeGraceMs,
      };
    },
  };
}
