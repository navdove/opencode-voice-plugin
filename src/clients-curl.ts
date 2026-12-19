/**
 * OpenCode Voice STT/TTS clients using curl subprocess.
 * Works around macOS Local Network permission issues with Node.js.
 *
 * Services:
 * - STT: Cohere Transcribe 2 Nano (CrispASR) at 127.0.0.1:8088
 * - TTS: Kokoro af_heart at 127.0.0.1:8880
 */

import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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

interface CurlResult {
  stdout: Buffer;
  stderr: string;
}

function curl(args: string[], timeoutMs = 30000): Promise<CurlResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "curl",
      args,
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.toString("utf-8")?.trim() || err.message;
          reject(new Error(`curl failed: ${detail}`));
          return;
        }
        resolve({ stdout: stdout as Buffer, stderr: stderr.toString("utf-8") });
      },
    );
  });
}

/**
 * Cohere STT client using curl
 */
export async function transcribe(audio: Buffer, options?: { language?: string; format?: string }): Promise<SttResult> {
  const format = options?.format || "wav";
  const dir = join(tmpdir(), "opencode-voice");
  mkdirSync(dir, { recursive: true });
  const tempFile = join(dir, `stt-${randomUUID()}.${format}`);

  try {
    writeFileSync(tempFile, audio);

    const args = ["-sS", "-f", "-X", "POST", `${STT_URL}/v1/audio/transcriptions`];
    args.push("-F", `file=@${tempFile}`, "-F", "model=whisper-1");
    if (options?.language) args.push("-F", `language=${options.language}`);

    const { stdout } = await curl(args);
    const data = JSON.parse(stdout.toString("utf-8"));

    return {
      text: data.text || "",
      language: data.language,
      duration: data.duration,
    };
  } finally {
    try {
      unlinkSync(tempFile);
    } catch {}
  }
}

/**
 * Kokoro TTS client using curl
 */
export async function synthesize(text: string, options?: TtsOptions): Promise<Buffer> {
  const body = JSON.stringify({
    model: "kokoro",
    input: text,
    voice: options?.voice || "af_heart",
    response_format: options?.format || "mp3",
    speed: options?.speed ?? 1.0,
  });

  const { stdout } = await curl(
    [
      "-sS",
      "-f",
      "-X",
      "POST",
      `${TTS_URL}/v1/audio/speech`,
      "-H",
      "Content-Type: application/json",
      "--data-binary",
      body,
    ],
    60000,
  );

  if (stdout.length === 0) throw new Error("TTS returned empty audio");
  return stdout;
}

/**
 * List available TTS voices from Kokoro
 */
export async function listVoices(): Promise<string[]> {
  const { stdout } = await curl(["-sS", "-f", `${TTS_URL}/v1/audio/voices`], 10000);
  const data = JSON.parse(stdout.toString("utf-8"));

  return (data.voices || data.data || []).map((v: any) => v.id || v.name || v);
}

/**
 * Health check for both services
 */
export async function healthCheck(): Promise<{ stt: boolean; tts: boolean }> {
  const [sttResult, ttsResult] = await Promise.allSettled([
    curl(["-sS", "-f", "--max-time", "4", `${STT_URL}/health`], 6000),
    curl(["-sS", "-f", "--max-time", "4", `${TTS_URL}/v1/audio/voices`], 6000),
  ]);

  return {
    stt: sttResult.status === "fulfilled",
    tts: ttsResult.status === "fulfilled",
  };
}