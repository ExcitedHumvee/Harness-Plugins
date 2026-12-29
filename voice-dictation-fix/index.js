/**
 * Host marker for the voice dictation fix.
 *
 * All behaviour lives in the browser half (`./client`): the shipped voice
 * input plugin records with `MediaRecorder` and then hands the recorded blob
 * to `AudioContext.decodeAudioData`. Some Chromium/Electron builds (including
 * the VS Code integrated browser) reject that blob with `EncodingError:
 * Unable to decode audio data`, which the DSH UI surfaces as
 * "Speech recognition failed: Unable to decode audio data".
 *
 * The browser half replaces only audio-only `MediaRecorder` instances with a
 * raw-PCM recorder and bridges `decodeAudioData` for the recordings it made,
 * so dictation no longer depends on the browser's media decoder. Nothing is
 * needed on the Host.
 *
 * @returns {void}
 */
export function apply() {}
