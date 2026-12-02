# Thai female moderator voice pack

31 pre-rendered Thai lines for **Chibi Party Box**, generated locally with **F5-TTS-THAI v1** from the user's female reference clip `ref.wav` in `C:\Users\tassa\Documents\vibecode\thai-voice`.

- Language: Thai (`th`)
- Sample rate: 24 kHz mono
- Format: MP3, 64 kbps, loudness-normalised
- Files: `th/*.mp3`
- Mapping: `manifest.json` and `voice-lines.json`
- Total size: ~0.95 MB

## How it is used

`js/tts.js` tries the matching recorded clip first when the host language is Thai. If the file is missing, fetch/decode fails, or the browser cannot play Web Audio, it falls back to `window.speechSynthesis`; if no Thai TTS voice exists, it falls back to the Web Audio bell cue.

The single-file HTML can be copied without this folder; the game still works using browser TTS. Copy the `audio/` folder beside `index.html` to enable the recorded female voice.

## ⚠️ Voice consent

The reference voice is user-provided. Do not redistribute this voice pack publicly or use it to impersonate the speaker without permission.

## Regenerate

The generation helper is in the source project at `tests/generate-voice-pack.py`; the text manifest is `audio/voice-lines.json`.
