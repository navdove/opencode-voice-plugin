# OpenCode Voice Plugin

Hands-free voice input/output for OpenCode using OpenAI-compatible STT/TTS services.
Configure the endpoints with `KNET_STT_URL` / `KNET_TTS_URL` or a config file.

## Services

- **STT**: OpenAI-compatible endpoint (`KNET_STT_URL`, default `http://127.0.0.1:8088`)
- **TTS**: OpenAI-compatible endpoint (`KNET_TTS_URL`, default `http://127.0.0.1:8880`)

## Installation

### Option 1: Local Plugin Directory

```bash
cp -r /path/to/opencode-voice-plugin ~/.config/opencode/plugins/
```

### Option 2: Project Configuration

Add to `opencode.jsonc`:

```jsonc
{
  "plugins": ["/path/to/opencode-voice-plugin"]
}
```

## File locations

| What | Path |
|---|---|
| Source checkout (this repo) | `/path/to/opencode-voice-plugin` |
| Installed plugin loaded by OpenCode | `~/.config/opencode/plugins/voice` |
| Private endpoint overrides (git-ignored) | `~/.config/opencode/plugins/voice/local.json` or `~/.config/opencode/voice.json` |
| Compiled audio helper cache | `~/.cache/opencode/voice-helper/aec-helper` |
| Plugin log | `~/.local/state/opencode/voice/voice.log` |

## Environment Variables

Set the service URLs:

```bash
export KNET_STT_URL="http://127.0.0.1:8088"
export KNET_TTS_URL="http://127.0.0.1:8880"
```

Or put them in `~/.config/opencode/voice.json` (or a git-ignored `local.json` beside the plugin):

```json
{
  "sttUrl": "http://127.0.0.1:8088",
  "ttsUrl": "http://127.0.0.1:8880"
}
```


## Tools

### `voice_transcribe`

Transcribe audio to text using Cohere STT.

**Input:**
- `audio` (required): Base64-encoded audio data
- `format`: Audio format (wav, mp3, ogg, flac) - default: wav
- `language`: Language code (auto-detect if omitted)

**Example:**
```python
import base64
audio_b64 = base64.b64encode(open("recording.wav", "rb").read()).decode()
# Tool call: voice_transcribe(audio=audio_b64, format="wav")
```

### `voice_speak`

Convert text to speech using Kokoro TTS.

**Input:**
- `text` (required): Text to synthesize
- `voice`: Voice ID (default: af_heart)
- `speed`: Speech speed 0.5-2.0 (default: 1.0)
- `format`: Output format (mp3, opus, wav, flac) - default: mp3

**Output:** Base64-encoded audio data

### `voice_list_voices`

List available Kokoro TTS voices.

**Output:** List of voice IDs

## Voice modes

- **Push-to-talk** (`Ctrl+Shift+R`): record (toggle) → transcribe → send as a prompt.
- **Speak last response** (`Ctrl+Shift+S`): synthesize and play the last assistant answer.
- **Persistent voice mode** (`Ctrl+Alt+V`, `/voice-mode` / `/vm`): continuous hands-free listening; sends each utterance as a prompt and speaks only the final answer (reasoning and pre-tool commentary are skipped).
  - **Barge-in**: speak while the answer is playing to interrupt. `ok, go on` / `continue` / `keep going` etc. resume paused playback from the same sample; `repeat` restarts it; `stop`, `pause`, `quiet`, `enough`, `thanks` stop playback silently; anything else becomes a new prompt. Single non-control words (coughs, "mm") don't interrupt.
  - **Talk while busy**: input stays live while the agent is working; new utterances are sent as steer prompts and delivered before the agent's next model call.
  - **Question forms**: when OpenCode asks a multiple-choice question, the question and numbered options are spoken (`Option 1: …`, `Option 2: …`); answer by number, ordinal, option label, or free text.
  - **Echo handling**: on macOS a small Swift helper uses Apple voice processing (AEC) for mic capture and playback in one voice-processing graph. A rolling echo floor, peak-echo threshold, transcript echo guard, and post-speech cooldown prevent speaker bleed from triggering interruptions.
- **Dictation mode** (`Ctrl+Alt+D`, `/voice-dictation` / `/vd` / `/dictation`): continuous voice input, replies stay on screen and are not spoken; question forms are left to the TUI.
- **Speak-only mode** (`Ctrl+Alt+S`, `/voice-speak` / `/vs` / `/speak-only`): replies to typed prompts are spoken automatically; the microphone stays off (no listening, no barge-in). Press the shortcut again to stop playback and exit.
- **Health check** (`Ctrl+Shift+V`, `/voice-health`): check STT/TTS service availability.

The first time persistent mode starts, the macOS audio helper is compiled with `swiftc` and cached at `~/.cache/opencode/voice-helper/aec-helper`.

### Tuning variables

| Variable | Default | Purpose |
|---|---|---|
| `KNET_STT_URL` | `http://127.0.0.1:8088` | STT endpoint |
| `KNET_TTS_URL` | `http://127.0.0.1:8880` | TTS endpoint |
| `KNET_VOICE` | `af_heart` | Kokoro voice |
| `KNET_SPEECH_RMS` | `0.02` | Idle VAD speech threshold |
| `KNET_BARGE_IN_RMS` | `0.03` | Minimum barge-in RMS |
| `KNET_BARGE_ECHO_FACTOR` | `1.6` | Floor echo multiplier |
| `KNET_BARGE_ECHO_PEAK_FACTOR` | `2.0` | 90th-percentile echo multiplier |
| `KNET_BARGE_MIN_WORDS` | `2` | Words needed to interrupt a reply |
| `KNET_FRAGMENT_WAIT_MS` | `2000` | Wait for the rest of an unfinished phrase |
| `KNET_STREAM_SPEECH` | unset | Set to `1` for live sentence streaming (may speak pre-tool commentary) |
| `KNET_CUE_AFTER_MS` / `KNET_CUE_EVERY_MS` / `KNET_CUE_MAX` | `800` / `3000` / `5` | Thinking-cue blip timing |
| `KNET_STT_PROMPT` | OpenCode vocabulary | Whisper vocabulary prompt |

## API Endpoints

### STT (Cohere/CrispASR, OpenAI-compatible)

```
POST http://127.0.0.1:8088/v1/audio/transcriptions
Content-Type: multipart/form-data

file: <audio binary>
model: whisper-1
language: <optional>
```

**Response:**
```json
{
  "text": "transcribed text"
}
```

### TTS (Kokoro, OpenAI-compatible)

```
POST http://127.0.0.1:8880/v1/audio/speech
Content-Type: application/json

{
  "model": "kokoro",
  "input": "text to synthesize",
  "voice": "af_heart",
  "response_format": "mp3",
  "speed": 1.0
}
```

**Response:** Audio binary (MP3/Opus/WAV/FLAC)

## macOS Local Network Permission

Node.js on macOS requires explicit permission to access local network devices. If you see `EHOSTUNREACH` errors:

1. Open **System Settings** → **Privacy & Security** → **Local Network**
2. Enable your terminal app (iTerm, Terminal, VS Code, etc.)
3. Restart the terminal completely

**Workaround:** The plugin uses `curl` subprocess by default, which doesn't require this permission.

## Troubleshooting

Check service health:

```bash
curl http://127.0.0.1:8088/health
curl http://127.0.0.1:8880/v1/audio/voices
```

Test the plugin:

```bash
cd /path/to/opencode-voice-plugin
node test-curl.js
```

View plugin logs:

```bash
grep knet.voice ~/.local/state/opencode/voice/voice.log
```

### Structured debug log

The TUI plugin and server plugin append JSONL events to
`~/.local/state/opencode/voice/voice.log` (rotated to `.1` at 2 MiB):

```bash
tail -f ~/.local/state/opencode/voice/voice.log
# e.g. inspect barge-in decisions and levels
grep '"event":"barge\.' ~/.local/state/opencode/voice/voice.log
```

Events cover mode on/off, AEC helper startup and exit, idle VAD speech
levels (`peakRms`, `totalMs`), STT/TTS timing, playback start/end with echo
floor and peak RMS, barge transcripts and how each was classified
(`echo_ignored`, `continue`, `repeat`, `stop_only`, `single_word_resume`,
`new_request`), fragments, form questions/answers, streaming turns, manual
push-to-talk, speak-only responses, and server tool calls.

| Variable | Default | Purpose |
|---|---|---|
| `KNET_LOG_FILE` | `~/.local/state/opencode/voice/voice.log` | Log path |
| `KNET_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `KNET_LOG_MAX_BYTES` | `2097152` | Rotate to `<file>.1` above this size |
| `KNET_LOG_CONSOLE` | unset | Set to `1` to also `console.warn` each event |

## Available Voices

Top voices from Kokoro TTS:

- `af_heart` (default, grade A)
- `af_bella` (grade A-)
- `af_nicole` (grade B-)
- `bf_emma` (grade B-)
- `bm_george` (grade C)
- `bm_daniel` (grade C)

Full list: Use `voice_list_voices` tool or visit `${KNET_TTS_URL}/v1/audio/voices`

## License

No license file is included yet.