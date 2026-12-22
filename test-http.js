#!/usr/bin/env node
/**
 * Test the http-based client (bypasses fetch, works around macOS Local Network permissions)
 */

import * as http from "http";
import { writeFileSync } from "fs";

const STT_URL = process.env.KNET_STT_URL || "http://127.0.0.1:8088";
const TTS_URL = process.env.KNET_TTS_URL || "http://127.0.0.1:8880";

function httpRequest(url, options, body) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || "GET",
      headers: options.headers,
    }, (res) => {
      const chunks = [];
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

async function test() {
  console.log("=== OpenCode Voice STT/TTS Test (http module) ===\n");

  // Health checks
  console.log("1. Health checks...");
  try {
    const sttHealth = await httpRequest(`${STT_URL}/health`, { method: "GET" });
    const sttData = JSON.parse(sttHealth.data.toString());
    console.log(`   STT: ✓ ${sttData.status}`);
  } catch (e) {
    console.log(`   STT: ✗ ${e.message}`);
    process.exit(1);
  }

  try {
    const ttsHealth = await httpRequest(`${TTS_URL}/v1/audio/voices`, { method: "GET" });
    const ttsData = JSON.parse(ttsHealth.data.toString());
    console.log(`   TTS: ✓ ${ttsData.voices.length} voices\n`);
  } catch (e) {
    console.log(`   TTS: ✗ ${e.message}`);
    process.exit(1);
  }

  // Test TTS
  console.log("2. TTS synthesis...");
  const ttsBody = JSON.stringify({
    model: "kokoro",
    input: "Testing http module voice plugin",
    voice: "af_heart",
    response_format: "mp3",
  });

  const ttsRes = await httpRequest(`${TTS_URL}/v1/audio/speech`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(ttsBody),
    },
  }, Buffer.from(ttsBody));

  if (ttsRes.status !== 200) {
    console.error(`   TTS failed: ${ttsRes.status} ${ttsRes.data.toString()}`);
    process.exit(1);
  }

  writeFileSync("/tmp/test-voice-http.mp3", ttsRes.data);
  console.log(`   Generated ${ttsRes.data.length} bytes → /tmp/test-voice-http.mp3\n`);

  // Test STT
  console.log("3. STT transcription...");
  const boundary = "----TestBoundary" + Math.random().toString(36).substring(2);
  const parts = [];
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`));
  parts.push(ttsRes.data);
  parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`));
  parts.push(Buffer.from(`--${boundary}--\r\n`));

  const sttBody = Buffer.concat(parts);
  const sttRes = await httpRequest(`${STT_URL}/v1/audio/transcriptions`, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": sttBody.length,
    },
  }, sttBody);

  if (sttRes.status !== 200) {
    console.error(`   STT failed: ${sttRes.status} ${sttRes.data.toString()}`);
    process.exit(1);
  }

  const sttData = JSON.parse(sttRes.data.toString());
  console.log(`   Transcribed: "${sttData.text}"\n`);

  console.log("=== All tests passed ===");
}

test().catch(err => {
  console.error("Test failed:", err.message);
  process.exit(1);
});