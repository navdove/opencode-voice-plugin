/**
 * OpenCode Voice Plugin - OpenCode Voice STT/TTS integration
 *
 * Provides voice_transcribe and voice_speak tools using:
 * - Cohere STT (127.0.0.1:8088) for speech-to-text
 * - Kokoro TTS (127.0.0.1:8880) for text-to-speech
 *
 * Uses curl subprocess to work around macOS Local Network permission issues.
 */
import { Plugin } from "@opencode/plugin";
import { appendFileSync, mkdirSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { transcribe, synthesize, listVoices, healthCheck } from "./clients-curl.js";

const LOG_FILE = process.env.KNET_LOG_FILE || join(homedir(), ".local", "state", "opencode", "voice", "voice.log");

function log(event: string, data: Record<string, unknown> = {}, level: "info" | "warn" | "error" = "info") {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(
      LOG_FILE,
      JSON.stringify({ ts: new Date().toISOString(), level, event, pid: process.pid, component: "server", ...data }) + "\n",
    );
  } catch {}
}

function clip(text: unknown, max = 300): string {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}…[${s.length}]` : s;
}

const MIME_BY_FORMAT: Record<string, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
};

export default Plugin.define({
  id: "knet.voice",
  async setup(ctx) {
    // Check service health on load
    const health = await healthCheck();
    log("server.setup", { health, logFile: LOG_FILE }, health.stt && health.tts ? "info" : "warn");
    if (!health.stt || !health.tts) {
      console.warn(`[knet.voice] Service health: STT=${health.stt ? "up" : "DOWN"}, TTS=${health.tts ? "up" : "DOWN"}`);
    }

    // Register STT tool
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "voice_transcribe",
        description:
          "Transcribe audio to text using OpenCode Voice Cohere STT (CrispASR). " +
          "Provide base64-encoded audio (WAV, MP3, or OGG) and optional language code.",
        input: {
          type: "object",
          properties: {
            audio: {
              type: "string",
              description: "Base64-encoded audio data",
            },
            format: {
              type: "string",
              enum: ["wav", "mp3", "ogg", "flac"],
              description: "Audio format (default: wav)",
            },
            language: {
              type: "string",
              description: "Language code (e.g., 'en', 'fr'). Auto-detect if omitted.",
            },
          },
          required: ["audio"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const { audio, format, language } = input as {
            audio: string;
            format?: string;
            language?: string;
          };
          const started = Date.now();
          const audioBuffer = Buffer.from(audio, "base64");
          log("tool.voice_transcribe.start", { bytes: audioBuffer.length, format: format || "wav", language: language || null });
          try {
            const result = await transcribe(audioBuffer, { language, format });
            log("tool.voice_transcribe.done", { ms: Date.now() - started, chars: result.text.length, text: clip(result.text, 500) });
            return {
              content: [{ type: "text", text: result.text }],
            };
          } catch (err: any) {
            log("tool.voice_transcribe.error", { ms: Date.now() - started, error: String(err?.message || err) }, "error");
            throw err;
          }
        },
      });
    });

    // Register TTS tool
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "voice_speak",
        description:
          "Convert text to speech using OpenCode Voice Kokoro TTS. " +
          "Returns audio (MP3 by default).",
        input: {
          type: "object",
          properties: {
            text: {
              type: "string",
              description: "Text to synthesize",
            },
            voice: {
              type: "string",
              description: "Voice ID (default: af_heart). Use voice_list_voices to see available voices.",
            },
            speed: {
              type: "number",
              minimum: 0.5,
              maximum: 2.0,
              description: "Speech speed (0.5-2.0, default: 1.0)",
            },
            format: {
              type: "string",
              enum: ["mp3", "opus", "wav", "flac"],
              description: "Output audio format (default: mp3)",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const { text, voice, speed, format } = input as {
            text: string;
            voice?: string;
            speed?: number;
            format?: "mp3" | "opus" | "wav" | "flac";
          };
          const started = Date.now();
          log("tool.voice_speak.start", { chars: text.length, voice: voice || "af_heart", speed: speed ?? 1.0, format: format || "mp3" });
          try {
            const audioBuffer = await synthesize(text, { voice, speed, format });
            const mime = MIME_BY_FORMAT[format || "mp3"] || "audio/mpeg";
            const ext = format || "mp3";
            log("tool.voice_speak.done", { ms: Date.now() - started, bytes: audioBuffer.length, format: ext });

            return {
              content: [
                {
                  type: "file",
                  uri: `data:${mime};base64,${audioBuffer.toString("base64")}`,
                  mime,
                  name: `speech.${ext}`,
                },
              ],
            };
          } catch (err: any) {
            log("tool.voice_speak.error", { ms: Date.now() - started, error: String(err?.message || err) }, "error");
            throw err;
          }
        },
      });
    });

    // Register voice list tool
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "voice_list_voices",
        description: "List available Kokoro TTS voices.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async () => {
          const started = Date.now();
          try {
            const voices = await listVoices();
            log("tool.voice_list_voices.done", { ms: Date.now() - started, count: voices.length });
            return {
              content: [
                {
                  type: "text",
                  text: `Available voices:\n${voices.map((v) => `- ${v}`).join("\n")}`,
                },
              ],
            };
          } catch (err: any) {
            log("tool.voice_list_voices.error", { ms: Date.now() - started, error: String(err?.message || err) }, "error");
            throw err;
          }
        },
      });
    });

    // Register health check command
    await ctx.command.transform((editor) => {
      editor.add({
        name: "voice-health",
        description: "Check STT/TTS service health",
        execute: async ({ sessionID, delivery }) => {
          const health = await healthCheck();
          log("command.voice_health", { sessionID, health }, health.stt && health.tts ? "info" : "warn");
          const status = `STT: ${health.stt ? "✓ up" : "✗ down"}\nTTS: ${health.tts ? "✓ up" : "✗ down"}`;

          await ctx.session.prompt({
            sessionID,
            text: status,
            delivery,
          });
        },
      });
    });

    console.log("[knet.voice] Plugin loaded. Tools: voice_transcribe, voice_speak, voice_list_voices");
  },
});