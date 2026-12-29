# dsh-voice-dictation-fix

Fixes the DSH microphone dictation error:

> Speech recognition failed: Unable to decode audio data

## Why it happens

The shipped `@deepseek-ai/dsh-experimental-client-ui-voice-input` plugin records
with the browser's `MediaRecorder`, then calls
`AudioContext.decodeAudioData` on the recorded blob before resampling it to
16 kHz and uploading it to the Host.

Some Chromium/Electron and Firefox builds reject the container/codec that
`MediaRecorder` produced. The rejection is a DOMException whose message is
`Unable to decode audio data`, which the voice plugin renders as
`Speech recognition failed: <message>`. The VS Code integrated browser
(Electron 43 / Chromium) is one known trigger. The failure happens after a
successful microphone capture, so the local SenseVoice model and cloud provider
are not involved.

`decodeAudioData` is only used to turn the recorder blob into an
`AudioBuffer`; the voice plugin already has its own `OfflineAudioContext`
resampler. Avoiding that decoder removes the failure entirely.

## What this bundle does

The browser half installs a small page-level shim when DSH boots:

1. **Audio-only `MediaRecorder` instances** are replaced with a recorder that
   captures raw float PCM from a `ScriptProcessorNode` on a private
   `AudioContext`, then emits a WAV blob carrying a private token in a `JUNK`
   chunk. Video streams and non-audio `MediaRecorder` users still get the
   native recorder.
2. **`BaseAudioContext.prototype.decodeAudioData`** is bridged. A blob carrying
   the private token resolves directly to an `AudioBuffer` built from the
   captured samples — no media decoder involved. Every other buffer goes to
   the original `decodeAudioData` untouched.

The voice plugin's remaining pipeline is unchanged: it resamples the returned
`AudioBuffer` to 16 kHz with `OfflineAudioContext`, encodes the canonical mono
PCM16 WAV, and sends it to the Host.

The generated WAV is still a valid WAV (the token rides in a skipped `JUNK`
chunk), so if the bridge is ever bypassed the native decoder can still read it.
If `MediaRecorder` is unavailable, the shim does nothing and the voice plugin
reports its usual browser-unsupported message.

## Install

From a DSH agent session, install the bundle from this directory:

```text
plugin_manager action=install_bundle target=/Users/stanydesa/Desktop/Code Repos/Harness-Plugins/voice-dictation-fix
```

or with the DSH CLI (from outside a session):

```sh
dsh plugin --profile web add "/Users/stanydesa/Desktop/Code Repos/Harness-Plugins/voice-dictation-fix"
```

Then refresh the DSH page if the client module does not hot-apply. Bundles
contribute a composition layer; if the install result asks for a Host restart,
restart `dsh web` before retrying dictation.

## Verify

1. The plugin appears in **Plugins** as *Voice dictation fix*.
2. Open the composer microphone, speak for a couple of seconds, and press
   **Stop and transcribe**. The transcript should appear in the draft instead
   of the decode error.

What was verified when this version was rebuilt:

- The bundle satisfies the Harness-Plugins package contract and installs into
  the `web` profile.
- In headless Chromium and Firefox with a synthetic audio stream, the voice
  plugin's exact record → decode → resample flow produces a 16 kHz mono PCM16
  WAV even when the native `decodeAudioData` is replaced by a function that
  always rejects.
- Ordinary (non-token) WAV buffers are passed through to the native decoder.

## Remove

```text
plugin_manager action=remove_bundle target=dsh-voice-dictation-fix
```

or `dsh plugin --profile web remove dsh-voice-dictation-fix`, then refresh the
page. The plugin only touches page globals while it is active; removing it
restores the native `MediaRecorder` and `decodeAudioData` immediately.

## Scope and limits

- Only audio-only `MediaRecorder` instances are changed. Screen/video capture
  and any other `decodeAudioData` use keep native behaviour.
- The fix is client-side; it does not change the Host speech providers, models,
  or settings.
- If DSH changes the voice plugin to stop using `MediaRecorder` or
  `decodeAudioData`, this shim becomes inert and can be removed.
