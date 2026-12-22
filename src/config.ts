/**
 * Resolution of the OpenAI-compatible STT/TTS endpoints.
 *
 * Precedence:
 *   1. KNET_STT_URL / KNET_TTS_URL environment variables
 *   2. ~/.config/opencode/voice.json  ({ "sttUrl": "...", "ttsUrl": "..." })
 *   3. local.json beside the plugin package
 *   4. http://127.0.0.1:8088 and http://127.0.0.1:8880
 */
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

type LocalConfig = {
  sttUrl?: string;
  ttsUrl?: string;
  stt?: string;
  tts?: string;
};

function readConfig(path: string): LocalConfig {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as LocalConfig;
  } catch {}
  return {};
}

function loadLocalConfig(): LocalConfig {
  let pluginLocal: LocalConfig = {};
  try {
    const meta = import.meta as any;
    const dir = meta?.dir ?? meta?.dirname;
    if (dir) pluginLocal = readConfig(join(dir, "..", "local.json"));
  } catch {}
  const userConfig = readConfig(join(homedir(), ".config", "opencode", "voice.json"));
  return { ...pluginLocal, ...userConfig };
}

const local = loadLocalConfig();

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export const STT_URL = trimSlash(
  process.env.KNET_STT_URL || local.sttUrl || local.stt || "http://127.0.0.1:8088",
);
export const TTS_URL = trimSlash(
  process.env.KNET_TTS_URL || local.ttsUrl || local.tts || "http://127.0.0.1:8880",
);
