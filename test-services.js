#!/usr/bin/env node
/**
 * Test script for OpenCode Voice STT/TTS services
 * Run: node test-services.js
 */

import { transcribe, synthesize, listVoices, healthCheck } from "./src/clients.js";

async function main() {
  console.log("=== OpenCode Voice STT/TTS Service Test ===\n");

  // Health check
  console.log("1. Health check...");
  const health = await healthCheck();
  console.log(`   STT: ${health.stt ? "✓ up" : "✗ down"}`);
  console.log(`   TTS: ${health.tts ? "✓ up" : "✗ down"}\n`);

  if (!health.stt || !health.tts) {
    console.error("Services not reachable. Check 127.0.0.1 connectivity.");
    process.exit(1);
  }

  // Test TTS
  console.log("2. Testing TTS synthesis...");
  const testText = "Hello from the OpenCode voice plugin test";
  const audioBuffer = await synthesize(testText, {
    voice: "af_heart",
    speed: 1.0,
    format: "mp3",
  });
  console.log(`   Generated ${audioBuffer.length} bytes of audio`);
  console.log(`   Saved to /tmp/test-voice.mp3\n`);

  // Save audio for manual inspection
  const fs = await import("fs");
  fs.writeFileSync("/tmp/test-voice.mp3", audioBuffer);

  // Test STT with the generated audio
  console.log("3. Testing STT transcription...");
  const result = await transcribe(audioBuffer, { format: "mp3" });
  console.log(`   Transcribed: "${result.text}"`);
  console.log(`   Language: ${result.language || "auto-detected"}\n`);

  // List voices
  console.log("4. Listing available voices...");
  const voices = await listVoices();
  console.log(`   Found ${voices.length} voices`);
  console.log(`   Sample: ${voices.slice(0, 5).join(", ")}...\n`);

  console.log("=== All tests passed ===");
}

main().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});