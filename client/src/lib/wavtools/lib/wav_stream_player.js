import { StreamProcessorSrc } from './worklets/stream_processor.js';
import { AudioAnalysis } from './analysis/audio_analysis.js';

/**
 * Plays audio streams received in raw PCM16 chunks from the browser
 * @class
 */
export class WavStreamPlayer {
  /**
   * Creates a new WavStreamPlayer instance
   * @param {{sampleRate?: number}} options
   * @returns {WavStreamPlayer}
   */
  constructor({ sampleRate = 44100 } = {}) {
    this.scriptSrc = StreamProcessorSrc;
    this.sampleRate = sampleRate;
    this.context = null;
    this.stream = null;
    this.analyser = null;
    this.audioContextResumeInterval = null;
    this.audioContextResumeInFlight = false;
    this.trackSampleOffsets = {};
    this.interruptedTrackIds = {};
  }

  /**
   * Connects the audio context and enables output to speakers
   * @returns {Promise<true>}
   */
  async resumeAudioContext(reason) {
    if (!this.context) {
      throw new Error('Cannot resume AudioContext before connect() creates it');
    }
    if (this.audioContextResumeInFlight) {
      console.info('[DoraAudio] AudioContext resume skipped; previous resume still in flight', {
        reason,
        state: this.context.state,
      });
      return;
    }

    this.audioContextResumeInFlight = true;
    try {
      console.info('[DoraAudio] AudioContext resume attempt', {
        reason,
        beforeState: this.context.state,
      });
      const outcome = await Promise.race([
        this.context.resume().then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 400)),
      ]);
      console.info('[DoraAudio] AudioContext resume result', {
        reason,
        outcome,
        afterState: this.context.state,
      });
    } catch (e) {
      console.error('[DoraAudio] AudioContext resume failed', { reason, error: e });
    } finally {
      this.audioContextResumeInFlight = false;
    }
  }

  startAudioContextResumeRetryLoop() {
    if (this.audioContextResumeInterval) {
      clearInterval(this.audioContextResumeInterval);
      this.audioContextResumeInterval = null;
    }

    this.audioContextResumeInterval = setInterval(async () => {
      if (!this.context) {
        clearInterval(this.audioContextResumeInterval);
        this.audioContextResumeInterval = null;
        return;
      }

      if (this.context.state === 'suspended') {
        await this.resumeAudioContext('retry-loop');
        console.info('[DoraAudio] Retry resume, state:', this.context.state);
      } else {
        console.info('[DoraAudio] AudioContext running; clearing retry loop', {
          state: this.context.state,
        });
        clearInterval(this.audioContextResumeInterval);
        this.audioContextResumeInterval = null;
      }
    }, 500);
  }

  async connect() {
    this.context = new AudioContext({ sampleRate: this.sampleRate });
    console.info('[DoraAudio] WavStreamPlayer.connect initial', {
      requestedSampleRate: this.sampleRate,
      actualSampleRate: this.context.sampleRate,
      state: this.context.state,
    });
    this.context.addEventListener('statechange', () => {
      console.info('[DoraAudio] AudioContext statechange', {
        state: this.context?.state,
      });
    });
    this.startAudioContextResumeRetryLoop();
    await this.resumeAudioContext('initial-connect');
    console.info('[DoraAudio] State after resume:', this.context.state);
    try {
      await this.context.audioWorklet.addModule(this.scriptSrc);
      console.info('[DoraAudio] audioWorklet module loaded', { scriptSrc: this.scriptSrc });
    } catch (e) {
      console.error('[DoraAudio] audioWorklet module failed', e);
      throw new Error(`Could not add audioWorklet module: ${this.scriptSrc}`);
    }
    const analyser = this.context.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0.1;
    this.analyser = analyser;
    return true;
  }

  /**
   * Gets the current frequency domain data from the playing track
   * @param {"frequency"|"music"|"voice"} [analysisType]
   * @param {number} [minDecibels] default -100
   * @param {number} [maxDecibels] default -30
   * @returns {import('./analysis/audio_analysis.js').AudioAnalysisOutputType}
   */
  getFrequencies(
    analysisType = 'frequency',
    minDecibels = -100,
    maxDecibels = -30
  ) {
    if (!this.analyser) {
      throw new Error('Not connected, please call .connect() first');
    }
    return AudioAnalysis.getFrequencies(
      this.analyser,
      this.sampleRate,
      null,
      analysisType,
      minDecibels,
      maxDecibels
    );
  }

  /**
   * Starts audio streaming
   * @private
   * @returns {Promise<true>}
   */
  _start() {
    const streamNode = new AudioWorkletNode(this.context, 'stream_processor');
    streamNode.connect(this.context.destination);
    console.info('[DoraAudio] stream_processor connected to AudioContext.destination', {
      contextState: this.context?.state,
      sampleRate: this.context?.sampleRate,
    });
    streamNode.port.onmessage = (e) => {
      const { event } = e.data;
      if (event === 'stop') {
        streamNode.disconnect();
        this.stream = null;
      } else if (event === 'offset') {
        const { requestId, trackId, offset } = e.data;
        const currentTime = offset / this.sampleRate;
        this.trackSampleOffsets[requestId] = { trackId, offset, currentTime };
      }
    };
    this.analyser.disconnect();
    streamNode.connect(this.analyser);
    this.stream = streamNode;
    return true;
  }

  /**
   * Adds 16BitPCM data to the currently playing audio stream
   * You can add chunks beyond the current play point and they will be queued for play
   * @param {ArrayBuffer|Int16Array} arrayBuffer
   * @param {string} [trackId]
   * @returns {Int16Array}
   */
  add16BitPCM(arrayBuffer, trackId = 'default') {
    if (typeof trackId !== 'string') {
      throw new Error(`trackId must be a string`);
    } else if (this.interruptedTrackIds[trackId]) {
      return;
    }
    if (!this.stream) {
      this._start();
    }
    let buffer;
    if (arrayBuffer instanceof Int16Array) {
      buffer = arrayBuffer;
    } else if (arrayBuffer instanceof ArrayBuffer) {
      buffer = new Int16Array(arrayBuffer);
    } else {
      throw new Error(`argument must be Int16Array or ArrayBuffer`);
    }
    console.info('[DoraAudio] add16BitPCM writing audio chunk', {
      trackId,
      samples: buffer.length,
      bytes: buffer.byteLength,
      contextState: this.context?.state,
      hasStream: Boolean(this.stream),
    });
    this.stream.port.postMessage({ event: 'write', buffer, trackId });
    return buffer;
  }

  /**
   * Gets the offset (sample count) of the currently playing stream
   * @param {boolean} [interrupt]
   * @returns {{trackId: string|null, offset: number, currentTime: number}}
   */
  async getTrackSampleOffset(interrupt = false) {
    if (!this.stream) {
      return null;
    }
    const requestId = crypto.randomUUID();
    this.stream.port.postMessage({
      event: interrupt ? 'interrupt' : 'offset',
      requestId,
    });
    let trackSampleOffset;
    while (!trackSampleOffset) {
      trackSampleOffset = this.trackSampleOffsets[requestId];
      await new Promise((r) => setTimeout(() => r(), 1));
    }
    const { trackId } = trackSampleOffset;
    if (interrupt && trackId) {
      this.interruptedTrackIds[trackId] = true;
    }
    return trackSampleOffset;
  }

  /**
   * Strips the current stream and returns the sample offset of the audio
   * @param {boolean} [interrupt]
   * @returns {{trackId: string|null, offset: number, currentTime: number}}
   */
  async interrupt() {
    return this.getTrackSampleOffset(true);
  }
}

globalThis.WavStreamPlayer = WavStreamPlayer;
