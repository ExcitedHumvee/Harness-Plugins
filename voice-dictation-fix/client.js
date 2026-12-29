/**
 * Browser half of the voice dictation fix.
 *
 * The shipped DSH voice-input plugin records with `MediaRecorder` and then
 * calls `AudioContext.decodeAudioData` on the recorded blob. Some
 * Chromium/Electron and Firefox builds reject that recorder's output with
 *
 *   EncodingError: Unable to decode audio data
 *
 * which the voice plugin shows as "Speech recognition failed: Unable to
 * decode audio data". The VS Code integrated browser is one known trigger.
 * The exact decoder quirk is irrelevant here because this bundle removes the
 * decoder from the dictation path entirely.
 *
 * This plugin removes the browser media decoder from the dictation path:
 *
 * 1. Audio-only `MediaRecorder` instances are replaced with a recorder that
 *    captures raw float PCM from a `ScriptProcessorNode` and emits a WAV blob
 *    carrying a private token in a `JUNK` chunk.
 * 2. `BaseAudioContext.prototype.decodeAudioData` is bridged so a recording
 *    bearing that token is resolved directly to an `AudioBuffer` built from
 *    the captured PCM. Any other buffer goes to the browser's original
 *    decoder untouched.
 *
 * The rest of the voice plugin is unchanged: it still resamples the returned
 * `AudioBuffer` to 16 kHz with an `OfflineAudioContext` and uploads the
 * canonical WAV to the Host. Video recordings, explicitly non-audio streams,
 * and every other `decodeAudioData` caller keep their native behaviour.
 */

window.__ModuleLoader__.load({
  id: 'dsh-voice-dictation-fix',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    /** Native recorder kept for video and other explicit uses. */
    const NativeMediaRecorder = globalThis.MediaRecorder;

    /** Recordings awaiting the voice plugin's `decodeAudioData` call. */
    const pending = new Map();

    /** Token embedded in the generated WAV's `JUNK` chunk. */
    const TOKEN_MAGIC = 'DSHPCM01';
    const TOKEN_LENGTH = 12;

    /** Lifetime of an unconsumed recording; dictation consumes it immediately. */
    const ENTRY_TTL_MS = 60_000;

    /** Hard cap so a forgotten recording cannot grow without bound. */
    const MAX_CAPTURE_SECONDS = 300;

    /** The active installation's disposer, if any. */
    let disposeCaptureFix = null;

    /**
     * Write a short ASCII string into a byte array.
     * @param bytes - destination bytes.
     * @param at - starting offset.
     * @param text - ASCII text to write.
     */
    function writeAscii(bytes, at, text) {
      for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
    }

    /**
     * Read a short ASCII string from a byte array.
     * @param bytes - source bytes.
     * @param at - starting offset.
     * @param end - exclusive end offset.
     * @returns the decoded ASCII string.
     */
    function readAscii(bytes, at, end) {
      let text = '';
      for (let i = at; i < end; i++) text += String.fromCharCode(bytes[i]);
      return text;
    }

    /**
     * Create the unpredictable token that links a WAV blob to its PCM.
     * @returns 12 lowercase hex characters.
     */
    function randomToken() {
      const bytes = new Uint8Array(TOKEN_LENGTH / 2);
      globalThis.crypto.getRandomValues(bytes);
      let token = '';
      for (const byte of bytes) token += byte.toString(16).padStart(2, '0');
      return token;
    }

    /**
     * Encode mono float samples as a PCM16 WAV at their native sample rate.
     *
     * The private token rides in a `JUNK` chunk, which ordinary WAV decoders
     * skip, so the blob would still be valid if it ever reached a native
     * decoder.
     *
     * @param samples - mono float samples in [-1, 1].
     * @param sampleRate - source sample rate in Hz.
     * @param token - registry token for these samples.
     * @returns complete little-endian WAV bytes.
     */
    function encodeWav(samples, sampleRate, token) {
      const junkSize = 20;
      const headerBytes = 12 + 8 + junkSize + 8 + 16 + 8;
      const bytes = new Uint8Array(headerBytes + samples.length * 2);
      const view = new DataView(bytes.buffer);
      writeAscii(bytes, 0, 'RIFF');
      view.setUint32(4, bytes.length - 8, true);
      writeAscii(bytes, 8, 'WAVE');
      let at = 12;
      writeAscii(bytes, at, 'JUNK');
      view.setUint32(at + 4, junkSize, true);
      writeAscii(bytes, at + 8, TOKEN_MAGIC + token);
      at += 8 + junkSize;
      writeAscii(bytes, at, 'fmt ');
      view.setUint32(at + 4, 16, true);
      view.setUint16(at + 8, 1, true);
      view.setUint16(at + 10, 1, true);
      view.setUint32(at + 12, sampleRate, true);
      view.setUint32(at + 16, sampleRate * 2, true);
      view.setUint16(at + 20, 2, true);
      view.setUint16(at + 22, 16, true);
      at += 24;
      writeAscii(bytes, at, 'data');
      view.setUint32(at + 4, samples.length * 2, true);
      at += 8;
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(at + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    /**
     * Find the private token in a WAV byte buffer.
     * @param buffer - the buffer handed to `decodeAudioData`.
     * @returns the token, or null when this is not one of our recordings.
     */
    function readToken(buffer) {
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 32) return null;
      const bytes = new Uint8Array(buffer);
      if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 12) !== 'WAVE') return null;
      const view = new DataView(buffer);
      let at = 12;
      while (at + 8 <= bytes.length) {
        const id = readAscii(bytes, at, at + 4);
        const size = view.getUint32(at + 4, true);
        const body = at + 8;
        if (size > bytes.length - body) return null;
        if (id === 'JUNK' && size >= TOKEN_MAGIC.length + TOKEN_LENGTH
          && readAscii(bytes, body, body + TOKEN_MAGIC.length) === TOKEN_MAGIC) {
          return readAscii(bytes, body + TOKEN_MAGIC.length, body + TOKEN_MAGIC.length + TOKEN_LENGTH);
        }
        if (id === 'data') return null;
        at = body + size + (size & 1);
      }
      return null;
    }

    /**
     * Build a one-channel AudioBuffer from captured samples.
     * @param context - the BaseAudioContext the caller invoked.
     * @param samples - captured mono float samples.
     * @param sampleRate - their source sample rate.
     * @returns an AudioBuffer accepted by OfflineAudioContext.
     */
    function bufferFromSamples(context, samples, sampleRate) {
      const length = Math.max(1, samples.length);
      const buffer = context.createBuffer(1, length, sampleRate);
      const target = buffer.getChannelData(0);
      target.set(samples.subarray(0, Math.min(target.length, samples.length)));
      return buffer;
    }

    /**
     * Replace `decodeAudioData` with a bridge for our own recordings.
     * @returns a disposer that restores the previous implementation.
     */
    function installDecoderBridge() {
      const Base = globalThis.BaseAudioContext
        ?? (globalThis.AudioContext || globalThis.webkitAudioContext);
      const proto = Base && Base.prototype;
      if (!proto || typeof proto.decodeAudioData !== 'function') return () => {};

      const original = proto.decodeAudioData;
      /**
       * Resolve our own recordings without consulting the media decoder.
       * @param arrayBuffer - the recorded bytes.
       * @param success - optional legacy success callback.
       * @param failure - optional legacy failure callback.
       * @returns a promise for the decoded AudioBuffer.
       */
      function decodeAudioData(arrayBuffer, success, failure) {
        let token = null;
        try {
          token = readToken(arrayBuffer);
        } catch {
          token = null;
        }
        const entry = token === null ? undefined : pending.get(token);
        if (entry !== undefined) {
          try {
            const buffer = bufferFromSamples(this, entry.samples, entry.sampleRate);
            pending.delete(token);
            globalThis.clearTimeout(entry.timer);
            const result = Promise.resolve(buffer);
            if (typeof success === 'function') {
              result.then(success, typeof failure === 'function' ? failure : () => {});
            }
            return result;
          } catch {
            // Keep the entry for its TTL; the native decoder gets this attempt.
          }
        }
        return original.call(this, arrayBuffer, success, failure);
      }

      proto.decodeAudioData = decodeAudioData;
      return () => {
        if (proto.decodeAudioData === decodeAudioData) proto.decodeAudioData = original;
      };
    }

    /**
     * Audio-only replacement for MediaRecorder that captures raw PCM.
     *
     * Supports the subset the voice plugin uses: construction, `start()`,
     * `stop()`, `state`, `mimeType`, and the `dataavailable` / `stop` / `error`
     * events. Other Web MediaRecorder users delegate to the native recorder.
     */
    class PcmMediaRecorder {
      constructor(stream) {
        this.stream = stream;
        this.state = 'inactive';
        this.mimeType = 'audio/wav';
        this.audioBitsPerSecond = 0;
        this.videoBitsPerSecond = 0;
        this.ondataavailable = null;
        this.onstop = null;
        this.onstart = null;
        this.onerror = null;
        this.onpause = null;
        this.onresume = null;
        this._listeners = new Map();
        this._context = null;
        this._source = null;
        this._processor = null;
        this._sink = null;
        this._chunks = [];
        this._frames = 0;
      }

      /** @returns whether a MIME type can be recorded. */
      static isTypeSupported(type) {
        if (typeof type !== 'string') return false;
        if (/^audio\/(wav|x-wav|wave|pcm)/i.test(type)) return true;
        return typeof NativeMediaRecorder.isTypeSupported === 'function'
          ? NativeMediaRecorder.isTypeSupported(type)
          : false;
      }

      /**
       * Register an event listener.
       * @param type - event name.
       * @param listener - callback.
       */
      addEventListener(type, listener) {
        if (typeof listener !== 'function') return;
        const listeners = this._listeners.get(type) ?? new Set();
        listeners.add(listener);
        this._listeners.set(type, listeners);
      }

      /**
       * Remove an event listener.
       * @param type - event name.
       * @param listener - callback.
       */
      removeEventListener(type, listener) {
        this._listeners.get(type)?.delete(listener);
      }

      /**
       * Invoke a handler property and every listener for one event.
       * @param type - event name.
       * @param event - event object.
       */
      _emit(type, event) {
        const handler = this[`on${type}`];
        if (typeof handler === 'function') {
          try {
            handler.call(this, event);
          } catch (error) {
            globalThis.reportError?.(error);
          }
        }
        for (const listener of this._listeners.get(type) ?? []) {
          try {
            listener.call(this, event);
          } catch (error) {
            globalThis.reportError?.(error);
          }
        }
      }

      /**
       * Begin capturing the stream's audio as raw PCM.
       * @throws when already recording or Web Audio/microphone capture is unavailable.
       */
      start() {
        if (this.state === 'recording') {
          throw new DOMException('The MediaRecorder is already recording', 'InvalidStateError');
        }
        const AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioCtor || !this.stream) {
          throw new DOMException('Audio recording is unavailable', 'NotSupportedError');
        }
        let context;
        try {
          context = new AudioCtor();
          const source = context.createMediaStreamSource(this.stream);
          const processor = context.createScriptProcessor(4096, 1, 1);
          const sink = context.createGain();
          sink.gain.value = 0;
          const frameLimit = (context.sampleRate || 48000) * MAX_CAPTURE_SECONDS;
          processor.onaudioprocess = (event) => {
            if (this.state !== 'recording' || this._frames >= frameLimit) return;
            const data = event.inputBuffer.getChannelData(0);
            this._chunks.push(new Float32Array(data));
            this._frames += data.length;
          };
          source.connect(processor);
          processor.connect(sink);
          sink.connect(context.destination);
          try {
            void context.resume?.()?.catch?.(() => {});
          } catch {
            // A running context needs no resume; a gesture-created one is already running.
          }
          this._context = context;
          this._source = source;
          this._processor = processor;
          this._sink = sink;
          this.state = 'recording';
        } catch (error) {
          try {
            context?.close?.()?.catch?.(() => {});
          } catch {
            // Ignore cleanup failure; the original error is authoritative.
          }
          this.state = 'inactive';
          throw error;
        }
        this._emit('start', new Event('start'));
      }

      /** Release the capture graph without touching the stream's tracks. */
      _detach() {
        if (this._processor) {
          this._processor.onaudioprocess = null;
          try {
            this._processor.disconnect();
          } catch {
            // Already disconnected.
          }
        }
        try {
          this._source?.disconnect();
        } catch {
          // Already disconnected.
        }
        try {
          this._sink?.disconnect();
        } catch {
          // Already disconnected.
        }
        this._source = null;
        this._processor = null;
        this._sink = null;
      }

      /**
       * Stop capturing and emit the recording as a WAV blob.
       * @throws when the recorder is not recording.
       */
      stop() {
        if (this.state !== 'recording') {
          throw new DOMException('The MediaRecorder is not recording', 'InvalidStateError');
        }
        this.state = 'inactive';
        this._detach();
        const context = this._context;
        this._context = null;
        const sampleRate = context && context.sampleRate ? context.sampleRate : 48000;

        let total = 0;
        for (const chunk of this._chunks) total += chunk.length;
        const samples = new Float32Array(total);
        let at = 0;
        for (const chunk of this._chunks) {
          samples.set(chunk, at);
          at += chunk.length;
        }
        this._chunks = [];
        this._frames = 0;

        if (samples.length === 0) {
          globalThis.setTimeout(() => {
            this._emit('dataavailable', dataEvent(new Blob([], { type: 'audio/wav' })));
            this._emit('stop', new Event('stop'));
            try {
              context?.close?.()?.catch?.(() => {});
            } catch {
              // Context already closed.
            }
          }, 0);
          return;
        }

        const token = randomToken();
        const timer = globalThis.setTimeout(() => pending.delete(token), ENTRY_TTL_MS);
        pending.set(token, { samples, sampleRate, timer });
        const wav = encodeWav(samples, sampleRate, token);
        globalThis.setTimeout(() => {
          this._emit('dataavailable', dataEvent(new Blob([wav], { type: 'audio/wav' })));
          this._emit('stop', new Event('stop'));
          try {
            context?.close?.()?.catch?.(() => {});
          } catch {
            // Context already closed.
          }
        }, 0);
      }

      /** Pause state changes only; capture continues until `stop()`. */
      pause() {
        if (this.state !== 'recording') {
          throw new DOMException('The MediaRecorder is not recording', 'InvalidStateError');
        }
        this.state = 'paused';
        this._emit('pause', new Event('pause'));
      }

      /** Resume a paused recorder. */
      resume() {
        if (this.state !== 'paused') {
          throw new DOMException('The MediaRecorder is not paused', 'InvalidStateError');
        }
        this.state = 'recording';
        this._emit('resume', new Event('resume'));
      }

      /** No-op: this recorder emits one blob at `stop()`. */
      requestData() {}
    }

    /**
     * Build a `dataavailable` event carrying the recorded blob.
     * @param data - the recorded blob.
     * @returns the event.
     */
    function dataEvent(data) {
      try {
        return new MessageEvent('dataavailable', { data });
      } catch {
        const event = new Event('dataavailable');
        Object.defineProperty(event, 'data', { value: data });
        return event;
      }
    }

    /**
     * Replacement for the `MediaRecorder` constructor.
     *
     * Audio-only streams (the dictation case) use the PCM recorder; video
     * streams keep the native recorder so screen/video capture is untouched.
     *
     * @param stream - the MediaStream to record.
     * @param options - optional native MediaRecorder options.
     * @returns a recorder instance.
     */
    function MediaRecorderShim(stream, options) {
      if (!new.target) return new MediaRecorderShim(stream, options);
      const audioTracks = typeof stream?.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
      const videoTracks = typeof stream?.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
      if (audioTracks.length === 0 || videoTracks.length > 0) {
        return new NativeMediaRecorder(stream, options);
      }
      return new PcmMediaRecorder(stream, options);
    }

    Object.setPrototypeOf(MediaRecorderShim, NativeMediaRecorder);
    MediaRecorderShim.prototype = NativeMediaRecorder.prototype;
    MediaRecorderShim.isTypeSupported = (type) => PcmMediaRecorder.isTypeSupported(type);
    // Native MediaRecorder exposes `stream`, `state`, `mimeType`, and the bit
    // rate fields as getter-only accessors. PcmMediaRecorder must therefore not
    // inherit from NativeMediaRecorder.prototype, or those assignments throw.
    Object.defineProperty(MediaRecorderShim, Symbol.hasInstance, {
      value: (value) => value instanceof NativeMediaRecorder || value instanceof PcmMediaRecorder,
    });

    /**
     * Install the capture shim and decoder bridge for this page.
     * @returns a disposer restoring the native globals.
     */
    function installCaptureFix() {
      if (disposeCaptureFix !== null) return disposeCaptureFix;
      if (typeof NativeMediaRecorder !== 'function') return () => {};
      const restoreDecoder = installDecoderBridge();
      globalThis.MediaRecorder = MediaRecorderShim;
      disposeCaptureFix = () => {
        disposeCaptureFix = null;
        if (globalThis.MediaRecorder === MediaRecorderShim) globalThis.MediaRecorder = NativeMediaRecorder;
        restoreDecoder();
        for (const [token, entry] of pending) {
          globalThis.clearTimeout(entry.timer);
          pending.delete(token);
        }
      };
      return disposeCaptureFix;
    }

    /**
     * Activate the fix.
     * @param ctx - Client plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => installCaptureFix(), 'voice-dictation-fix: PCM capture shim');
    }

    exports.apply = apply;
    return module.exports;
  },
});
