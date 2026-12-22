#!/usr/bin/env node
/**
 * Test using curl subprocess (bypasses Node.js fetch network restrictions)
 */

import { execSync } from "child_process";
import { writeFileSync } from "fs";

const STT_URL = process.env.KNET_STT_URL || "http://127.0.0.1:8088";
const TTS_URL = process.env.KNET_TTS_URL || "http://127.0.0.1:8880";

function curl(url, options = {}) {
  let cmd = `curl -s`;
  if (options.method) cmd += ` -X ${options.method}`;
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      cmd += ` -H "${k}: ${v}"`;
    }
  }
  if (options.data) cmd += ` -d '${JSON.stringify(options.data)}'`;
  if (options.form) cmd += ` -F "file=@${options.form}" -F "model=whisper-1"`;
  cmd += ` "${url}"`;
  return execSync(cmd, { encoding: "buffer", maxBuffer: 10 * 1024 * 1024 });
}

async function test() {
  console.log("=== OpenCode Voice STT/TTS Test (curl-based) ===\n");

  // Health checks
  console.log("1. Health checks...");
  try {
    const sttHealth = JSON.parse(curl(`${STT_URL}/health`));
    console.log(`   STT: ✓ ${sttHealth.status}`);
  } catch (e) {
    console.log(`   STT: ✗ ${e.message}`);
    process.exit(1);
  }

  try {
    const ttsHealth = JSON.parse(curl(`${TTS_URL}/v1/audio/voices`));
    console.log(`   TTS: ✓ ${ttsHealth.voices.length} voices\n`);
  } catch (e) {
    console.log(`   TTS: ✗ ${e.message}`);
    process.exit(1);
  }

  // Test TTS
  console.log("2. TTS synthesis...");
  const audioBuffer = curl(`${TTS_URL}/v1/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    data: {
      model: "kokoro",
      input: "Testing curl-based voice plugin",
      voice: "af_heart",
      response_format: "mp3",
    },
  });
  writeFileSync("/tmp/test-voice-curl.mp3", audioBuffer);
  console.log(`   Generated ${audioBuffer.length} bytes → /tmp/test-voice-curl.mp3\n`);

  // Test STT
  console.log("3. STT transcription...");
  // Save audio to temp file for curl -F
  writeFileSync("/tmp/test-stt-input.mp3", audioBuffer);
  const sttResult = execSync(
    `curl -s -X POST ${STT_URL}/v1/audio/transcriptions -F "file=@/tmp/test-stt-input.mp3" -F "model=whisper-1"`,
    { encoding: "utf-8" }
  );
  const sttData = JSON.parse(sttResult);
  console.log(`   Transcribed: "${sttData.text}"\n`);

  console.log("=== All tests passed ===");
}

test().catch(err => {
  console.error("Test failed:", err.message);
  process.exit(1);
});