# OpenCode Voice Voice Plugin for OpenCode

Voice input/output for OpenCode using OpenCode Voice local STT/TTS services.

## Services

- **STT**: Cohere Transcribe 2 Nano (CrispASR) at `127.0.0.1:8088`
- **TTS**: Kokoro af_heart at `127.0.0.1:8880`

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

## Environment Variables

Override default service URLs:

```bash
export KNET_STT_URL="http://127.0.0.1:8088"
export KNET_TTS_URL="http://127.0.0.1:8880"
```

Or use IP addresses directly:

```bash
export KNET_STT_URL="http://127.0.0.1:8088"
export KNET_TTS_URL="http://127.0.0.1:8880"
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

## Commands

### `/voice-health`

Check STT/TTS service health and status.

## TUI Keybindings

- `Ctrl+Shift+V`: Check voice services health
- `Ctrl+Shift+T`: Transcribe clipboard audio (TODO)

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
opencode logs | grep knet.voice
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
push-to-talk, and server tool calls.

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

Full list: Use `voice_list_voices` tool or visit `http://127.0.0.1:8880/v1/audio/voices`

## License

No license file is included yet.