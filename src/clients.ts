/**
 * OpenCode Voice STT/TTS clients for OpenCode voice plugin.
 *
 * Services (from fleet-design.json):
 * - Cohere STT: 127.0.0.1:8088 (Cohere Transcribe 2 Nano / CrispASR)
 * - Kokoro TTS: 127.0.0.1:8880 (Kokoro af_heart, OpenAI-compatible)
 *
 * Note: Uses http module instead of fetch to work around macOS Local Network permission issues.
 */

import * as http from "http";
import * as https from "https";
import { URL } from "url";

const STT_URL = process.env.KNET_STT_URL || "http://127.0.0.1:8088";
const TTS_URL = process.env.KNET_TTS_URL || "http://127.0.0.1:8880";

export interface SttResult {
  text: string;
  language?: string;
  duration?: number;
}

export interface TtsOptions {
  voice?: string;
  speed?: number;
  format?: "mp3" | "opus" | "wav" | "flac";
}

/**
 * HTTP request helper (works around macOS Local Network permission issues with fetch)
 */
function httpRequest(url: string, options: http.RequestOptions, body?: Buffer): Promise<{ status: number; data: Buffer; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === "https:";
    const requestModule = isHttps ? https : http;

    const req = requestModule.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || "GET",
      headers: options.headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode || 0,
          data: Buffer.concat(chunks),
          headers: res.headers,
        });
      });
    });

    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Cohere STT client (CrispASR)
 * OpenAI-compatible: POST /v1/audio/transcriptions
 * Returns: { text }
 */
export async function transcribe(audio: Buffer, options?: { language?: string; format?: string }): Promise<SttResult> {
  const format = options?.format || "wav";
  const boundary = "----WebKitFormBoundary" + Math.random().toString(36).substring(2);

  // Build multipart form data
  const parts: Buffer[] = [];
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${format}"\r\nContent-Type: audio/${format}\r\n\r\n`));
  parts.push(audio);
  parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`));
  if (options?.language) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${options.language}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));

  const body = Buffer.concat(parts);

  const res = await httpRequest(`${STT_URL}/v1/audio/transcriptions`, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": body.length,
    },
  }, body);

  if (res.status !== 200) {
    throw new Error(`STT failed: ${res.status} ${res.data.toString("utf-8")}`);
  }

  const data = JSON.parse(res.data.toString("utf-8"));
  return {
    text: data.text || "",
    language: data.language,
    duration: data.duration,
  };
}

/**
 * Kokoro TTS client (OpenAI-compatible /v1/audio/speech)
 * Expects: POST /v1/audio/speech with { model, input, voice, response_format, speed }
 * Returns: audio buffer
 */
export async function synthesize(text: string, options?: TtsOptions): Promise<Buffer> {
  const body = JSON.stringify({
    model: "kokoro",
    input: text,
    voice: options?.voice || "af_heart",
    response_format: options?.format || "mp3",
    speed: options?.speed ?? 1.0,
  });

  const res = await httpRequest(`${TTS_URL}/v1/audio/speech`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  }, Buffer.from(body));

  if (res.status !== 200) {
    throw new Error(`TTS failed: ${res.status} ${res.data.toString("utf-8")}`);
  }

  return res.data;
}

/**
 * List available TTS voices from Kokoro
 */
export async function listVoices(): Promise<string[]> {
  const res = await httpRequest(`${TTS_URL}/v1/audio/voices`, {
    method: "GET",
  });

  if (res.status !== 200) {
    throw new Error(`Failed to list voices: ${res.status}`);
  }

  const data = JSON.parse(res.data.toString("utf-8"));
  // Adjust based on actual response shape
  return (data.voices || data.data || []).map((v: any) => v.id || v.name || v);
}

/**
 * Health check for both services
 */
export async function healthCheck(): Promise<{ stt: boolean; tts: boolean }> {
  const [sttRes, ttsRes] = await Promise.allSettled([
    httpRequest(`${STT_URL}/health`, { method: "GET" }),
    httpRequest(`${TTS_URL}/v1/audio/voices`, { method: "GET" }),
  ]);

  return {
    stt: sttRes.status === "fulfilled" && sttRes.value.status === 200,
    tts: ttsRes.status === "fulfilled" && ttsRes.value.status === 200,
  };
}