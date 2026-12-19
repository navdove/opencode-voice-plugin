#!/usr/bin/env node
/**
 * Simple test for OpenCode Voice STT/TTS services (no TypeScript needed)
 */

import { readFileSync, writeFileSync } from "fs";

const STT_URL = process.env.KNET_STT_URL || "http://127.0.0.1:8088";
const TTS_URL = process.env.KNET_TTS_URL || "http://127.0.0.1:8880";

async function test() {
  console.log("=== OpenCode Voice STT/TTS Test ===\n");

  // Health checks
  console.log("1. Health checks...");
  const [sttHealth, ttsHealth] = await Promise.allSettled([
    fetch(`${STT_URL}/health`),
    fetch(`${TTS_URL}/v1/audio/voices`),
  ]);

  const sttOk = sttHealth.status === "fulfilled" && sttHealth.value.ok;
  const ttsOk = ttsHealth.status === "fulfilled" && ttsHealth.value.ok;

  console.log(`   STT: ${sttOk ? "✓" : "✗"} ${sttOk ? (await sttHealth.value.json()).status : "DOWN"}`);
  console.log(`   TTS: ${ttsOk ? "✓" : "✗"} ${ttsOk ? "up" : "DOWN"}\n`);

  if (!sttOk || !ttsOk) {
    console.error("Services not reachable");
    process.exit(1);
  }

  // Test TTS
  console.log("2. TTS synthesis...");
  const ttsRes = await fetch(`${TTS_URL}/v1/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "kokoro",
      input: "Testing the voice plugin",
      voice: "af_heart",
      response_format: "mp3",
    }),
  });

  if (!ttsRes.ok) {
    console.error(`   TTS failed: ${ttsRes.status}`);
    process.exit(1);
  }

  const audioBuffer = Buffer.from(await ttsRes.arrayBuffer());
  writeFileSync("/tmp/test-voice.mp3", audioBuffer);
  console.log(`   Generated ${audioBuffer.length} bytes → /tmp/test-voice.mp3\n`);

  // Test STT
  console.log("3. STT transcription...");
  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: "audio/mpeg" });
  formData.append("file", blob, "test.mp3");
  formData.append("model", "whisper-1");

  const sttRes = await fetch(`${STT_URL}/v1/audio/transcriptions`, {
    method: "POST",
    body: formData,
  });

  if (!sttRes.ok) {
    console.error(`   STT failed: ${sttRes.status} ${await sttRes.text()}`);
    process.exit(1);
  }

  const sttData = await sttRes.json();
  console.log(`   Transcribed: "${sttData.text}"\n`);

  // List voices
  console.log("4. Available voices...");
  const voicesData = await ttsHealth.value.json();
  const voiceIds = voicesData.voices.map(v => v.id);
  console.log(`   Found ${voiceIds.length} voices`);
  console.log(`   Top 5: ${voiceIds.slice(0, 5).join(", ")}\n`);

  console.log("=== All tests passed ===");
}

test().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});