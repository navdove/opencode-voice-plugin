/**
 * OpenCode Voice Plugin - TUI extension
 *
 * Adds voice commands and status indicator to the terminal UI.
 * - Ctrl+Shift+V / /voice      : check STT/TTS service health
 * - Ctrl+Shift+R               : record (toggle) -> transcribe -> insert into prompt
 * - Ctrl+Shift+S               : speak the last assistant response
 * - Ctrl+Alt+V / /voice-mode   : persistent hands-free voice mode
 * - Ctrl+Alt+D / /voice-dictation : voice input only (replies stay on screen)
 * - Ctrl+Alt+S / /voice-speak  : speak-only mode (replies spoken, mic off)
 */
import { Plugin } from "@opencode/plugin/tui";
import { createSignal } from "solid-js";
import { execFile, spawn } from "child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { STT_URL, TTS_URL } from "./config.js";


// Persistent-mode VAD tuning (sox `silence` effect).
const VAD_THRESHOLD = process.env.KNET_VAD_THRESHOLD || "1%";
const VAD_START = process.env.KNET_VAD_START || "0.15";
const VAD_STOP = process.env.KNET_VAD_STOP || "1.2";
const SPEECH_RMS = Number(process.env.KNET_SPEECH_RMS) || 0.02;
const SPEECH_END_RMS = Number(process.env.KNET_SPEECH_END_RMS) || 0.01;
const SPEECH_START_FRAMES = Number(process.env.KNET_SPEECH_START_FRAMES) || 3;
const IDLE_PREROLL_FRAMES = 5;
const MAX_UTTERANCE_SEC = Number(process.env.KNET_MAX_UTTERANCE_SEC) || 30;
const RESPONSE_TIMEOUT_MS = Number(process.env.KNET_RESPONSE_TIMEOUT_MS) || 300000;
const POST_SPEECH_COOLDOWN_MS = Number(process.env.KNET_COOLDOWN_MS) || 600;
const FRAGMENT_WAIT_MS = Number(process.env.KNET_FRAGMENT_WAIT_MS) || 2000;
const STT_PROMPT =
  process.env.KNET_STT_PROMPT ||
  "OpenCode, opencode, Qwen, Kokoro, voice mode, voice-mode, plugin, terminal, branch, commit, pull request, repo, STT, TTS.";

// Barge-in detection (mic RMS in 0..1 full-scale per 20ms frame, echo-cancelled).
const BARGE_IN_RMS = Number(process.env.KNET_BARGE_IN_RMS) || 0.03;
const BARGE_END_RMS = Number(process.env.KNET_BARGE_END_RMS) || 0.012;
const BARGE_FRAMES = Number(process.env.KNET_BARGE_FRAMES) || 4;
const BARGE_SKIP_MS = Number(process.env.KNET_BARGE_SKIP_MS) || 300;
const BARGE_MIN_WORDS = Number(process.env.KNET_BARGE_MIN_WORDS) || 2;
const BARGE_ECHO_FACTOR = Number(process.env.KNET_BARGE_ECHO_FACTOR) || 1.6;
const BARGE_ECHO_PEAK_FACTOR = Number(process.env.KNET_BARGE_ECHO_PEAK_FACTOR) || 2.0;
const BARGE_PREROLL_FRAMES = 4;
const PCM_FRAME_BYTES = 640; // 320 samples * 2 bytes = 20ms at 16kHz mono int16
const PCM_FRAME_MS = 20;

// By default speak only the final answer after the turn settles (never
// pre-tool commentary). Set KNET_STREAM_SPEECH=1 for live sentence streaming.
const STREAM_SPEECH = process.env.KNET_STREAM_SPEECH === "1";

// Thinking cue: soft blip if the model takes a while, like GitEar/DVA.
const CUE_AFTER_MS = Number(process.env.KNET_CUE_AFTER_MS) || 800;
const CUE_EVERY_MS = Number(process.env.KNET_CUE_EVERY_MS) || 3000;
const CUE_MAX = Number(process.env.KNET_CUE_MAX) || 5;

function cueSoundPath(): string | null {
  if (process.env.KNET_CUE_SOUND) {
    return existsSync(process.env.KNET_CUE_SOUND) ? process.env.KNET_CUE_SOUND : null;
  }
  for (const p of [
    "/System/Library/Sounds/Tink.aiff",
    "/System/Library/Sounds/Pop.aiff",
    "/System/Library/Sounds/Purr.aiff",
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

// ---- structured debug log (JSONL) -----------------------------------------
// Default: ~/.local/state/opencode/voice/voice.log
// Override with KNET_LOG_FILE. Level: KNET_LOG_LEVEL=debug|info|warn|error
// (default info). The file is rotated to .1 once it exceeds KNET_LOG_MAX_BYTES
// (default 2 MiB). Logging never throws into the voice path.
const LOG_FILE = process.env.KNET_LOG_FILE || join(homedir(), ".local", "state", "opencode", "voice", "voice.log");
const LOG_LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_LEVEL = (process.env.KNET_LOG_LEVEL || "info").toLowerCase();
const LOG_MAX_BYTES = Number(process.env.KNET_LOG_MAX_BYTES) || 2 * 1024 * 1024;
const LOG_CONSOLE = process.env.KNET_LOG_CONSOLE === "1";
let logDirReady = false;
let logWriteCount = 0;

function log(event: string, data: Record<string, unknown> = {}, level: "debug" | "info" | "warn" | "error" = "info") {
  const min = LOG_LEVELS[LOG_LEVEL] ?? LOG_LEVELS.info;
  if ((LOG_LEVELS[level] ?? LOG_LEVELS.info) < min) return;
  try {
    if (!logDirReady) {
      mkdirSync(dirname(LOG_FILE), { recursive: true });
      logDirReady = true;
    }
    logWriteCount++;
    if (logWriteCount === 1 || logWriteCount % 100 === 0) {
      try {
        if (statSync(LOG_FILE).size > LOG_MAX_BYTES) renameSync(LOG_FILE, `${LOG_FILE}.1`);
      } catch {}
    }
    const entry = { ts: new Date().toISOString(), level, event, pid: process.pid, ...data };
    appendFileSync(LOG_FILE, JSON.stringify(entry) + "\n");
    if (LOG_CONSOLE) console.warn(`[knet.voice] ${event}`, data);
  } catch {}
}

function clip(text: unknown, max = 300): string {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}…[${s.length}]` : s;
}

type TurnStream = {
  sessionID: string;
  epoch: number;
  buffer: string;
  queue: string[];
  done: boolean;
  sawText: boolean;
  assistantID: string | null;
  partHadDelta: boolean;
  mode: "speaking" | "silent";
  wake: (() => void) | null;
};

type ActiveRecording = { proc: ReturnType<typeof spawn>; file: string };

type SpeakResult =
  | { kind: "completed" }
  | { kind: "stopped" }
  | { kind: "barge"; text: string }
  | { kind: "repeat" };

type PendingForm = {
  id: string;
  sessionID: string;
  fields: any[];
  index: number;
  answers: Record<string, any>;
  epoch: number;
};

type ActivePlay = {
  file: string;
  startedAt: number;
  phase: "playing" | "barge" | "deciding" | "done";
  purpose: "answer" | "question";
  text: string;
  echoFloor: number;
  echoP90: number;
  rmsWindow: number[];
  peakRms: number;
  triggerRms: number;
  above: number;
  ring: Buffer[];
  utter: Buffer[];
  silentMs: number;
  totalMs: number;
  resolve: (result: SpeakResult | null) => void;
};

function aecSourcePath(): string {
  try {
    const dir = (import.meta as any)?.dir;
    if (dir && existsSync(join(dir, "aec-helper.swift"))) return join(dir, "aec-helper.swift");
  } catch {}
  return join(homedir(), ".config", "opencode", "plugins", "voice", "src", "aec-helper.swift");
}

let helperBuildPromise: Promise<string> | null = null;

function runCommand(cmd: string, args: string[], timeout = 60000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString("utf-8")?.trim() || err.message));
      else resolve();
    });
  });
}

function ensureAecHelperBinary(): Promise<string> {
  if (process.env.KNET_AEC_HELPER) {
    log("aec_helper.binary", { path: process.env.KNET_AEC_HELPER, mode: "env" }, "debug");
    return Promise.resolve(process.env.KNET_AEC_HELPER);
  }
  if (helperBuildPromise) return helperBuildPromise;
  helperBuildPromise = (async () => {
    const bin = join(homedir(), ".cache", "opencode", "voice-helper", "aec-helper");
    const src = aecSourcePath();
    let needsBuild = !existsSync(bin);
    try {
      if (existsSync(src) && statSync(src).mtimeMs > statSync(bin).mtimeMs) needsBuild = true;
    } catch {}
    log("aec_helper.binary_check", { src, bin, needsBuild });
    if (needsBuild) {
      if (!existsSync(src)) throw new Error("aec-helper.swift not found");
      mkdirSync(join(homedir(), ".cache", "opencode", "voice-helper"), { recursive: true });
      const tmp = `${bin}.${process.pid}.tmp`;
      const started = Date.now();
      log("aec_helper.build_start", { src });
      await runCommand("swiftc", ["-O", src, "-o", tmp], 90000);
      renameSync(tmp, bin);
      log("aec_helper.build_done", { ms: Date.now() - started });
    }
    return bin;
  })().catch((err) => {
    helperBuildPromise = null;
    log("aec_helper.build_error", { error: String(err?.message || err) }, "error");
    throw err;
  });
  return helperBuildPromise;
}

function pcmFrameRms(frame: Buffer): number {
  const n = Math.floor(frame.length / 2);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = frame.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

function writeWav16(path: string, pcm: Buffer, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
}

const CONTINUATION_RE = new RegExp(
  "^" +
    "(?:(?:ok|okay|okey|alright|right|yes|yeah|yep|sure|please|mm+|hmm+|uh[ -]?huh)(?:[,.;:!?-]+\\s*|\\s+))*" +
    "(?:go on|go ahead|continue(?: please)?|keep going|keep talking|carry on|resume|proceed|" +
    "finish(?:\\s+(?:your\\s+)?(?:thought|sentence|answer|response))?|" +
    "what were you saying|you were saying|as you were)" +
    "(?:[,.;:!?-]*\\s*(?:please|thanks|thank you))*" +
    "[.!?]*$",
  "i",
);

function isContinuationPhrase(text: string): boolean {
  const clean = text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, "");
  if (!clean) return false;
  return CONTINUATION_RE.test(clean);
}

// Whisper's stock phantoms on silence/noise (borrowed from GitEar/DVA hearing.py).
const PHANTOMS = [
  "thank you for watching",
  "thanks for watching",
  "subtitles by",
  "thank you to the channel",
  "please subscribe",
  "like and subscribe",
  "amara.org",
  "see you in the next video",
  "merci d'avoir regardé",
  "transcribed by",
  "transcription by",
];

function noiseReason(text: string): string | null {
  if (!text.replace(/\[[^\]]*\]|\([^)]*\)/g, "").trim()) return "silence";
  // Non-English scripts are almost always Whisper hallucinating on silence/noise.
  if (/[^\x00-\x7F‘’“”…–—]/.test(text)) return "another script";
  const low = text.toLowerCase();
  if (PHANTOMS.some((p) => low.includes(p))) return "a Whisper phantom";
  return null;
}

const DANGLING = new Set([
  "a", "an", "the", "to", "that", "and", "with", "have", "on", "in", "for", "of", "my", "is",
  "saying", "called", "about", "at", "from", "by", "or", "but", "if", "when",
]);
const FINISHED_SINGLE = new Set(["yes", "yeah", "no", "okay", "ok", "thanks", "sure"]);

function isUnfinished(text: string): boolean {
  const t = text.trim();
  const words = t.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean);
  if (/(,|\.\.\.|…|-)$/.test(t)) {
    return !(words.length <= 1 && words[0] && FINISHED_SINGLE.has(words[0]));
  }
  return words.length >= 2 && DANGLING.has(words[words.length - 1]);
}

const STOP_LISTENING_RE =
  /\b(stop|pause) listening\b|\bgo to sleep\b|\b(mute|turn off) the mic(rophone)?\b|\bmic off\b/i;
const STOP_ONLY_RE =
  /^\s*(?:(?:ok|okay|alright|that'?s|thats|i'?ve|ive|i have)[,\s]+)*(?:(?:stop|pause|quiet|be quiet|shut up|silence|mute|cancel|never ?mind|wait|hold on|no|nope|thanks|thank you|thanks a lot)(?:[,\s]+(?:already|now|please|it|that|reading|talking|speaking|to me))*|(?:i'?ve\s+|i\s+have\s+|i\s+)?(?:know\s+)?(?:heard|had)\s+(?:it|that|enough)(?:\s+enough)?|enough(?:\s+already|\s+please)?|stop\s+(?:talking|reading|speaking)(?:\s+please)?)[.!?]*\s*$/i;
  /^\W*(?:stop|quiet|be quiet|shut up|thanks|thank you|thanks a lot|never ?mind|cancel|wait|hold on|no|nope)\W*$/i;
const REPEAT_RE =
  /^\W*(?:say (?:that )?again|repeat(?: that)?(?: please)?|come again|what did you say|what was that)\W*$/i;
const SHORT_ANSWER_RE =
  /^\W*(?:yes|yeah|no|nope|never ?mind|cancel|stop|quiet|wait|repeat|help|thanks|thank you)\W*$/i;
const CORRECTION_RE =
  /^(?:(?:no|sorry)[, ]+)?(?:i meant|i mean|instead|actually|switch project|select project)\b/i;

function isStopListeningPhrase(text: string): boolean {
  return STOP_LISTENING_RE.test(text.trim());
}

function isStopOnlyPhrase(text: string): boolean {
  return STOP_ONLY_RE.test(text.trim());
}

function isRepeatPhrase(text: string): boolean {
  return REPEAT_RE.test(text.trim());
}

function wordCount(text: string): number {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
}

function extractSpeechChunks(stream: Pick<TurnStream, "buffer" | "queue">) {
  while (true) {
    stream.buffer = stream.buffer.replace(/^\s+/, "");
    if (!stream.buffer) break;
    const m = /[.!?]+["')\]]*(?=\s)|\n{2,}/.exec(stream.buffer);
    let end = -1;
    if (m) {
      end = m.index + m[0].length;
    } else if (stream.buffer.length > 240) {
      const cut = Math.max(
        stream.buffer.lastIndexOf(", "),
        stream.buffer.lastIndexOf("; "),
        stream.buffer.lastIndexOf(" "),
      );
      if (cut > 80) end = cut + 1;
    }
    if (end < 0) break;
    const chunk = stream.buffer.slice(0, end).trim();
    stream.buffer = stream.buffer.slice(end).replace(/^\s+/, "");
    if (chunk) stream.queue.push(chunk);
  }
}

function flushSpeechChunks(stream: Pick<TurnStream, "buffer" | "queue">) {
  extractSpeechChunks(stream);
  const rest = stream.buffer.trim();
  stream.buffer = "";
  if (rest) stream.queue.push(rest);
}

function splitFinalAnswer(text: string, maxChars = 4500): string[] {
  let rest = text.trim();
  if (!rest) return [];
  if (rest.length <= maxChars) return [rest];
  const chunks: string[] = [];
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n\n", maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf(". ", maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf(" ", maxChars);
    if (cut < 1) cut = maxChars;
    const step = rest[cut] === "." ? cut + 1 : cut;
    chunks.push(rest.slice(0, step).trim());
    rest = rest.slice(step).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

function bargeThreshold(play: Pick<ActivePlay, "echoFloor" | "echoP90">): number {
  return Math.max(
    BARGE_IN_RMS,
    play.echoFloor * BARGE_ECHO_FACTOR,
    play.echoP90 * BARGE_ECHO_PEAK_FACTOR,
  );
}

const ECHO_STOP_WORDS = new Set([
  "the", "and", "to", "of", "a", "an", "i", "is", "it", "you", "that", "this", "for", "on", "in", "with",
  "please", "can", "me", "my", "we", "are", "be", "will", "so", "at", "from", "as", "but", "or", "if",
]);

function speechTokens(text: string): string[] {
  return normalizeSpeech(text)
    .split(" ")
    .filter((w) => w.length > 1 && !ECHO_STOP_WORDS.has(w));
}

// True when a barge-in transcript is mostly words from what the assistant is
// currently saying — i.e. the microphone picked up the speakers, not the user.
function looksLikeEcho(transcript: string, spoken: string): boolean {
  if (!spoken) return false;
  const tw = speechTokens(transcript);
  if (tw.length < 3) return false;
  const sw = new Set(speechTokens(spoken));
  if (sw.size === 0) return false;
  let hit = 0;
  for (const w of tw) if (sw.has(w)) hit++;
  return hit / tw.length >= 0.65;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formFieldSpeech(field: any): string {
  const q = String(field?.description || field?.title || "").trim();
  const options = Array.isArray(field?.options) ? field.options : [];
  const parts: string[] = [];
  if (q) parts.push(q.endsWith(".") || q.endsWith("?") ? q : q + "?");
  options.forEach((opt: any, i: number) => {
    const label = String(opt?.label ?? opt?.value ?? "").trim();
    if (label) parts.push(`Option ${i + 1}: ${label}.`);
  });
  if (options.length) parts.push("Say the option number or its name.");
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function pickFormOption(text: string, field: any): { value: any; label: string } | null {
  const options = Array.isArray(field?.options) ? field.options : [];
  if (!options.length) return null;
  const norm = normalizeSpeech(text);
  if (!norm) return null;

  for (const token of norm.split(" ")) {
    let n = 0;
    if (/^\d+$/.test(token)) n = parseInt(token, 10);
    else if (NUMBER_WORDS[token]) n = NUMBER_WORDS[token];
    if (n >= 1 && n <= options.length) {
      const opt = options[n - 1];
      const label = String(opt?.label ?? opt?.value ?? "").trim();
      return { value: opt?.value ?? label, label };
    }
  }

  for (const opt of options) {
    const label = String(opt?.label ?? opt?.value ?? "").trim();
    const ln = normalizeSpeech(label);
    if (!ln) continue;
    if (norm === ln || norm.includes(ln) || (norm.length >= 4 && ln.includes(norm))) {
      return { value: opt?.value ?? label, label };
    }
  }
  return null;
}

export default Plugin.define({
  id: "knet.voice.cli",
  setup(context) {
    let recording: ActiveRecording | null = null;

    log("plugin.setup", {
      logFile: LOG_FILE,
      logLevel: LOG_LEVEL,
      sttUrl: STT_URL,
      ttsUrl: TTS_URL,
      streamSpeech: STREAM_SPEECH,
      vad: { speechRms: SPEECH_RMS, speechEndRms: SPEECH_END_RMS, startFrames: SPEECH_START_FRAMES, stopSec: VAD_STOP, maxSec: MAX_UTTERANCE_SEC },
      barge: { inRms: BARGE_IN_RMS, endRms: BARGE_END_RMS, frames: BARGE_FRAMES, skipMs: BARGE_SKIP_MS, minWords: BARGE_MIN_WORDS, echoFactor: BARGE_ECHO_FACTOR },
      cue: { afterMs: CUE_AFTER_MS, everyMs: CUE_EVERY_MS, max: CUE_MAX },
      fragmentWaitMs: FRAGMENT_WAIT_MS,
    });

    // Prebuild the echo-cancelling audio helper in the background.
    void ensureAecHelperBinary().catch(() => {});

    // ---- persistent voice mode state ----
    type VoiceModeKind = "full" | "dictation" | "speak-only";
    const [modeOn, setModeOn] = createSignal(false);
    const [dictationOn, setDictationOn] = createSignal(false);
    const [speakOnlyOn, setSpeakOnlyOn] = createSignal(false);
    let mode = false;
    let modeSilent = false;
    let modeSpeakOnly = false;
    let speakOnlySessionID: string | null = null;
    let speakOnlyTurn = 0;
    let speakOnlyPlayer: ReturnType<typeof spawn> | null = null;
    const modeKind = (): VoiceModeKind => (modeSpeakOnly ? "speak-only" : modeSilent ? "dictation" : "full");
    let epoch = 0;
    let vad: ActiveRecording | null = null;
    let vadTimer: ReturnType<typeof setTimeout> | null = null;
    let responseTimer: ReturnType<typeof setTimeout> | null = null;
    let awaiting: { sessionID: string; epoch: number } | null = null;
    let helperProc: ReturnType<typeof spawn> | null = null;
    let helperStartPromise: Promise<ReturnType<typeof spawn>> | null = null;
    let helperOutCarry: Buffer = Buffer.alloc(0);
    let activePlay: ActivePlay | null = null;
    let lastSpokenId: string | null = null;
    let fragment: { text: string; at: number; wait: number; sessionID: string; epoch: number } | null = null;
    let fragmentTimer: ReturnType<typeof setTimeout> | null = null;
    let fragmentWaitMs = FRAGMENT_WAIT_MS;

    // Idle listening VAD runs on the AEC helper's mic stream (no second mic process).
    let listenGate: { until: number; sessionID: string; epoch: number } | null = null;
    let idleVad: {
      phase: "quiet" | "speech";
      ring: Buffer[];
      frames: Buffer[];
      above: number;
      silentMs: number;
      totalMs: number;
      peakRms: number;
    } = { phase: "quiet", ring: [], frames: [], above: 0, silentMs: 0, totalMs: 0, peakRms: 0 };
    const resetIdleVad = () => {
      idleVad = { phase: "quiet", ring: [], frames: [], above: 0, silentMs: 0, totalMs: 0, peakRms: 0 };
    };
    const stopIdleListening = () => {
      listenGate = null;
      resetIdleVad();
    };

    let currentStream: TurnStream | null = null;
    let pendingForm: PendingForm | null = null;
    let recentSpoken: string[] = [];
    let cueTimer: ReturnType<typeof setTimeout> | null = null;
    let cueCount = 0;

    const stopThinkingCue = () => {
      if (cueTimer) {
        clearTimeout(cueTimer);
        cueTimer = null;
      }
    };

    const scheduleThinkingCue = () => {
      if (modeSilent || modeSpeakOnly || cueCount >= CUE_MAX || !mode || !awaiting) {
        cueTimer = null;
        return;
      }
      const delay = cueCount === 0 ? CUE_AFTER_MS : CUE_EVERY_MS;
      cueTimer = setTimeout(() => {
        cueTimer = null;
        if (!mode || !awaiting || activePlay) return;
        const sound = cueSoundPath();
        const viaHelper = !!(helperProc && helperProc.exitCode === null);
        log("cue.blip", { index: cueCount + 1, sound, viaHelper }, "debug");
        if (sound && viaHelper) {
          // Play through the AEC helper so echo cancellation removes the cue
          // from the live mic stream instead of tripping idle VAD.
          try {
            helperProc?.stdin?.write(`cue ${sound}\n`);
          } catch (err: any) {
            log("cue.error", { error: String(err?.message || err) }, "debug");
          }
        } else if (sound) {
          try {
            const proc = spawn("afplay", ["-v", "0.25", sound], { stdio: "ignore" });
            proc.once("error", (err) => log("cue.error", { error: err.message }, "debug"));
          } catch (err: any) {
            log("cue.error", { error: String(err?.message || err) }, "debug");
          }
        }
        cueCount++;
        if (cueCount < CUE_MAX && awaiting && !activePlay) scheduleThinkingCue();
      }, delay);
    };

    const startThinkingCue = () => {
      stopThinkingCue();
      if (modeSilent || modeSpeakOnly) return;
      cueCount = 0;
      scheduleThinkingCue();
    };

    const signalStream = (stream: TurnStream) => {
      const wake = stream.wake;
      stream.wake = null;
      if (wake) wake();
    };

    const clearFragment = () => {
      if (fragmentTimer) {
        clearTimeout(fragmentTimer);
        fragmentTimer = null;
      }
      fragment = null;
    };

    const resolveActivePlay = (play: ActivePlay, result: SpeakResult | null) => {
      if (activePlay === play) activePlay = null;
      try {
        unlinkSync(play.file);
      } catch {}
      try {
        play.resolve(result);
      } catch {}
    };

    // Cancel whatever is currently playing (and tell the helper to drop the rest).
    const stopActivePlayback = () => {
      const play = activePlay;
      if (!play) return;
      try {
        helperProc?.stdin?.write("stop\n");
      } catch {}
      resolveActivePlay(play, null);
    };

    const resumePausedPlayback = (play: ActivePlay, message?: string) => {
      if (!mode || activePlay !== play || play.phase !== "deciding") return;
      if (!helperProc || helperProc.exitCode !== null) {
        log("play.resume_skipped", { reason: "helper_not_running", purpose: play.purpose }, "warn");
        resolveActivePlay(play, null);
        return;
      }
      try {
        helperProc.stdin?.write("resume\n");
      } catch {
        log("play.resume_error", { purpose: play.purpose }, "error");
        resolveActivePlay(play, null);
        return;
      }
      log("play.resume", { purpose: play.purpose, message: message || "Resuming…" });
      play.phase = "playing";
      play.startedAt = Date.now();
      play.above = 0;
      play.ring = [];
      play.utter = [];
      play.silentMs = 0;
      play.totalMs = 0;
      context.ui.toast.show({
        title: "Voice",
        message: message || "Resuming…",
        variant: "success",
        duration: 1500,
      });
    };

    const finishBargeIn = (play: ActivePlay) => {
      play.phase = "deciding";
      const pcm = Buffer.concat(play.utter);
      play.utter = [];
      log("barge.capture_end", { pcmBytes: pcm.length, totalMs: play.totalMs, silentMs: play.silentMs });
      if (pcm.length < PCM_FRAME_BYTES) {
        log("barge.drop_empty", {}, "debug");
        resumePausedPlayback(play, "Resuming…");
        return;
      }
      const out = join(tmpdir(), `opencode-voice-barge-${Date.now()}.wav`);
      try {
        writeWav16(out, pcm, 16000);
      } catch {
        resumePausedPlayback(play, "Resuming…");
        return;
      }
      void decideBarge(play, out).catch((err) => {
        log("barge.decide_error", { error: String(err?.message || err) }, "error");
        context.ui.toast.show({
          message: `Voice error: ${err?.message || err}`,
          variant: "error",
        });
        resumePausedPlayback(play);
      });
    };

    const decideBarge = async (play: ActivePlay, file: string) => {
      let text = "";
      try {
        text = (await transcribeFile(file)).trim();
      } catch (err) {
        log("barge.transcribe_error", { error: String((err as any)?.message || err) }, "error");
        context.ui.toast.show({
          message: `Transcription failed: ${err?.message || err}`,
          variant: "error",
        });
        resumePausedPlayback(play, "Resuming…");
        return;
      }
      if (!mode || activePlay !== play || play.phase !== "deciding") return;
      log("barge.transcript", { purpose: play.purpose, text: clip(text, 500), chars: text.length });
      if (!text || noiseReason(text)) {
        log("barge.noise_ignored", { reason: !text ? "empty" : noiseReason(text), text: clip(text) });
        resumePausedPlayback(play, "Resuming…");
        return;
      }
      const echoed = recentSpoken.find((spoken) => looksLikeEcho(text, spoken));
      if (echoed) {
        // Speaker bleed / own speech picked up by the mic — never an interruption.
        const isQuestionAnswer =
          play.purpose === "question" &&
          pendingForm &&
          pickFormOption(text, pendingForm.fields[pendingForm.index]);
        if (!isQuestionAnswer) {
          log("barge.echo_ignored", {
            purpose: play.purpose,
            text: clip(text),
            spoken: clip(echoed),
            echoFloor: +play.echoFloor.toFixed(4),
            peakRms: +play.peakRms.toFixed(4),
          }, "warn");
          resumePausedPlayback(play, "Resuming…");
          return;
        }
      }
      if (isStopListeningPhrase(text)) {
        log("barge.stop_listening", { text: clip(text) });
        try {
          helperProc?.stdin?.write("stop\n");
        } catch {}
        resolveActivePlay(play, null);
        disableMode();
        return;
      }
      if (isContinuationPhrase(text)) {
        log("barge.continue", { text: clip(text), purpose: play.purpose });
        resumePausedPlayback(
          play,
          `Continuing: ${text.length > 40 ? text.slice(0, 37) + "…" : text}`,
        );
        return;
      }
      if (isRepeatPhrase(text)) {
        log("barge.repeat", { text: clip(text), purpose: play.purpose });
        try {
          helperProc?.stdin?.write("stop\n");
        } catch {}
        resolveActivePlay(play, { kind: "repeat" });
        return;
      }
      if (isStopOnlyPhrase(text)) {
        log("barge.stop_only", { text: clip(text), purpose: play.purpose });
        try {
          helperProc?.stdin?.write("stop\n");
        } catch {}
        resolveActivePlay(play, { kind: "stopped" });
        return;
      }
      if (play.purpose === "question") {
        // Any spoken words while reading a question are the answer (single
        // numbers like "two" or an option's name included).
        log("barge.question_answer", { text: clip(text) });
        try {
          helperProc?.stdin?.write("stop\n");
        } catch {}
        resolveActivePlay(play, { kind: "barge", text });
        return;
      }
      // A cough / "mm" / single non-command word shouldn't cut the answer short.
      if (wordCount(text) < BARGE_MIN_WORDS) {
        log("barge.single_word_resume", { text: clip(text), words: wordCount(text) });
        resumePausedPlayback(play, "Resuming…");
        return;
      }
      // A real new request: stop/discard the rest of the old audio.
      log("barge.new_request", { text: clip(text, 500), words: wordCount(text) });
      try {
        helperProc?.stdin?.write("stop\n");
      } catch {}
      context.ui.toast.show({
        title: "Voice",
        message: `Heard: ${text.length > 70 ? text.slice(0, 67) + "…" : text}`,
        variant: "success",
        duration: 2500,
      });
      resolveActivePlay(play, { kind: "barge", text });
    };

    const triggerBargeIn = (play: ActivePlay) => {
      play.phase = "barge";
      play.utter = play.ring.slice();
      play.totalMs = play.utter.length * PCM_FRAME_MS;
      play.silentMs = 0;
      log("barge.trigger", {
        purpose: play.purpose,
        rms: +play.triggerRms.toFixed(4),
        echoFloor: +play.echoFloor.toFixed(4),
        p90: +play.echoP90.toFixed(4),
        threshold: +bargeThreshold(play).toFixed(4),
        peakRms: +play.peakRms.toFixed(4),
        elapsedMs: Date.now() - play.startedAt,
        chars: play.text.length,
      });
      try {
        helperProc?.stdin?.write("pause\n");
      } catch {}
      context.ui.toast.show({
        title: "Voice",
        message: "Interrupted — listening…",
        variant: "info",
        duration: 1500,
      });
    };

    const processIdleFrame = (frame: Buffer) => {
      if (!mode || modeSpeakOnly || activePlay) return;
      // Listening stays armed while a turn is running so new utterances can
      // steer the busy agent (delivered before its next model call).
      if (!listenGate || listenGate.epoch !== epoch) return;
      if (Date.now() < listenGate.until) return;
      const sid = listenGate.sessionID;
      const ep = listenGate.epoch;

      if (idleVad.phase === "quiet") {
        idleVad.ring.push(Buffer.from(frame));
        if (idleVad.ring.length > IDLE_PREROLL_FRAMES) idleVad.ring.shift();
        const rms = pcmFrameRms(frame);
        if (rms >= SPEECH_RMS) idleVad.above++;
        else idleVad.above = 0;
        if (idleVad.above >= SPEECH_START_FRAMES) {
          idleVad.phase = "speech";
          idleVad.frames = idleVad.ring.slice();
          idleVad.ring = [];
          idleVad.silentMs = 0;
          idleVad.totalMs = idleVad.frames.length * PCM_FRAME_MS;
          idleVad.peakRms = rms;
          log("idle.speech_start", { rms: +rms.toFixed(4), threshold: SPEECH_RMS, frames: idleVad.above }, "debug");
        }
      } else {
        idleVad.frames.push(Buffer.from(frame));
        idleVad.totalMs += PCM_FRAME_MS;
        const rms = pcmFrameRms(frame);
        if (rms > idleVad.peakRms) idleVad.peakRms = rms;
        if (rms < SPEECH_END_RMS) idleVad.silentMs += PCM_FRAME_MS;
        else idleVad.silentMs = 0;
        if (idleVad.silentMs >= VAD_STOP * 1000 || idleVad.totalMs >= MAX_UTTERANCE_SEC * 1000) {
          const pcm = Buffer.concat(idleVad.frames);
          const peakRms = idleVad.peakRms;
          const endTotalMs = idleVad.totalMs;
          const endSilentMs = idleVad.silentMs;
          const endReason = idleVad.silentMs >= VAD_STOP * 1000 ? "silence" : "max";
          resetIdleVad();
          listenGate = null;
          log("idle.speech_end", {
            pcmBytes: pcm.length,
            totalMs: endTotalMs,
            silentMs: endSilentMs,
            peakRms: +peakRms.toFixed(4),
            reason: endReason,
          });
          const file = join(tmpdir(), `opencode-voice-live-${Date.now()}.wav`);
          try {
            writeWav16(file, pcm, 16000);
          } catch (err: any) {
            log("idle.wav_error", { error: String(err?.message || err) }, "error");
            scheduleListen(sid, ep, 200);
            return;
          }
          void handleUtterance(sid, ep, file).catch((err) => {
            log("idle.handle_error", { error: String(err?.message || err) }, "error");
            context.ui.toast.show({
              message: `Voice error: ${err?.message || err}`,
              variant: "error",
            });
            scheduleListen(sid, ep, 1200);
          });
        }
      }
    };

    const processHelperFrame = (frame: Buffer) => {
      const play = activePlay;
      if (!play) {
        processIdleFrame(frame);
        return;
      }
      if (play.phase !== "playing" && play.phase !== "barge") return;

      if (play.phase === "playing") {
        play.ring.push(Buffer.from(frame));
        if (play.ring.length > BARGE_PREROLL_FRAMES) play.ring.shift();
        const rms = pcmFrameRms(frame);
        if (rms > play.peakRms) play.peakRms = rms;
        // Slow envelope of the echo/noise floor so loud speaker bleed doesn't
        // look like speech; real barge-in jumps well above this floor.
        play.echoFloor = play.echoFloor + (rms - play.echoFloor) * 0.1;
        play.rmsWindow.push(rms);
        if (play.rmsWindow.length > 100) play.rmsWindow.shift();
        if (play.rmsWindow.length >= 60) {
          const sorted = play.rmsWindow.slice().sort((a, b) => a - b);
          play.echoP90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
        } else {
          play.echoP90 = 0;
        }
        if (Date.now() - play.startedAt < BARGE_SKIP_MS) return;
        const threshold = bargeThreshold(play);
        if (rms >= threshold) play.above++;
        else play.above = 0;
        if (play.above >= BARGE_FRAMES) {
          play.triggerRms = rms;
          triggerBargeIn(play);
        }
      } else if (play.phase === "barge") {
        play.utter.push(Buffer.from(frame));
        play.totalMs += PCM_FRAME_MS;
        const rms = pcmFrameRms(frame);
        if (rms < BARGE_END_RMS) play.silentMs += PCM_FRAME_MS;
        else play.silentMs = 0;
        if (play.silentMs >= VAD_STOP * 1000 || play.totalMs >= MAX_UTTERANCE_SEC * 1000) {
          finishBargeIn(play);
        }
      }
    };

    const killHelper = () => {
      const proc = helperProc;
      helperProc = null;
      helperStartPromise = null;
      helperOutCarry = Buffer.alloc(0);
      if (proc) {
        log("helper.kill");
        try {
          proc.stdin?.write("quit\n");
        } catch {}
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    };

    const ensureHelper = async (): Promise<ReturnType<typeof spawn>> => {
      if (helperProc && helperProc.exitCode === null) return helperProc;
      if (helperStartPromise) return helperStartPromise;

      helperStartPromise = (async () => {
        const bin = await ensureAecHelperBinary();
        if (!mode || modeSpeakOnly) throw new Error("voice mode is off");
        const spawnStart = Date.now();
        const proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
        log("helper.spawn", { bin });
        helperProc = proc;
        helperOutCarry = Buffer.alloc(0);
        try {
          proc.stdin?.on("error", () => {});
        } catch {}

        const ready = new Promise<void>((resolveReady, rejectReady) => {
          let settled = false;
          let errBuf = "";
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              log("helper.start_timeout", { timeoutMs: 15000 }, "error");
              rejectReady(new Error("audio helper start timeout"));
            }
          }, 15000);

          const failPlay = (message: string) => {
            if (helperProc !== proc) return;
            if (activePlay) {
              context.ui.toast.show({ message: `Playback failed: ${message}`, variant: "error" });
              resolveActivePlay(activePlay, null);
            }
          };

          proc.stderr?.on("data", (chunk: Buffer) => {
            errBuf += chunk.toString("utf-8");
            let idx: number;
            while ((idx = errBuf.indexOf("\n")) >= 0) {
              const line = errBuf.slice(0, idx).trim();
              errBuf = errBuf.slice(idx + 1);
              if (!line) continue;
              if (line === "RUNNING" && !settled) {
                settled = true;
                clearTimeout(timer);
                log("helper.ready", { startupMs: Date.now() - spawnStart });
                resolveReady();
              } else if (line === "PLAY_DONE") {
                log("helper.event", { line, activePlayPurpose: activePlay?.purpose ?? null }, "debug");
                if (activePlay && activePlay.phase === "playing") resolveActivePlay(activePlay, null);
              } else if (line.startsWith("PLAY_ERROR") || line.startsWith("ERROR")) {
                log("helper.event_error", { line }, "warn");
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  rejectReady(new Error(line));
                } else {
                  failPlay(line);
                }
              } else if (line === "PLAY_START" || line === "PAUSED" || line === "RESUMED" || line === "STOPPED") {
                log("helper.event", { line }, "debug");
              }
            }
          });

          proc.stdout?.on("data", (chunk: Buffer) => {
            if (helperProc !== proc) return;
            helperOutCarry = Buffer.concat([helperOutCarry, chunk]);
            while (helperOutCarry.length >= PCM_FRAME_BYTES) {
              const frame = helperOutCarry.subarray(0, PCM_FRAME_BYTES);
              helperOutCarry = helperOutCarry.subarray(PCM_FRAME_BYTES);
              processHelperFrame(frame);
            }
          });

          proc.once("error", (err) => {
            log("helper.error", { error: err?.message || String(err) }, "error");
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              rejectReady(err);
            } else {
              failPlay(err.message);
            }
          });

          proc.once("close", (code, signal) => {
            log("helper.close", { code, signal, mode }, code === 0 ? "debug" : "warn");
            if (helperProc === proc) helperProc = null;
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              rejectReady(new Error("audio helper exited"));
            }
            if (activePlay) resolveActivePlay(activePlay, null);
          });
        });

        await ready;
        return proc;
      })();

      try {
        const proc = await helperStartPromise;
        helperStartPromise = null;
        return proc;
      } catch (err) {
        helperStartPromise = null;
        log("helper.start_error", { error: String((err as any)?.message || err) }, "error");
        if (helperProc) {
          try {
            helperProc.kill("SIGTERM");
          } catch {}
          helperProc = null;
        }
        throw err;
      }
    };

    const stopListening = () => {
      if (vadTimer) {
        clearTimeout(vadTimer);
        vadTimer = null;
      }
      if (vad) {
        const rec = vad;
        vad = null;
        try {
          rec.proc.kill("SIGTERM");
        } catch {}
        try {
          unlinkSync(rec.file);
        } catch {}
      }
    };

    const stopResponseTimer = () => {
      if (responseTimer) {
        clearTimeout(responseTimer);
        responseTimer = null;
      }
    };

    const stopSpeakOnlyPlayback = () => {
      const player = speakOnlyPlayer;
      speakOnlyPlayer = null;
      if (player) {
        try {
          player.kill("SIGTERM");
        } catch {}
      }
    };

    const disableMode = (silent = false) => {
      if (!mode) return;
      const wasKind = modeKind();
      log("mode.off", { silent, epoch, mode: wasKind, dictation: modeSilent });
      mode = false;
      modeSilent = false;
      modeSpeakOnly = false;
      speakOnlySessionID = null;
      speakOnlyTurn++;
      setDictationOn(false);
      setSpeakOnlyOn(false);
      epoch++;
      awaiting = null;
      stopResponseTimer();
      stopThinkingCue();
      stopSpeakOnlyPlayback();
      if (currentStream) {
        currentStream.mode = "silent";
        currentStream.queue = [];
        signalStream(currentStream);
        currentStream = null;
      }
      clearFragment();
      pendingForm = null;
      recentSpoken = [];
      stopIdleListening();
      stopListening();
      if (activePlay) resolveActivePlay(activePlay, null);
      killHelper();
      setModeOn(false);
      if (!silent) {
        context.ui.toast.show({
          title: "Voice",
          message:
            wasKind === "speak-only"
              ? "Speak-only mode OFF"
              : wasKind === "dictation"
                ? "Dictation mode OFF"
                : "Voice mode OFF",
          variant: "info",
          duration: 2500,
        });
      }
    };

    const startSoxVad = (sessionID: string, myEpoch: number) => {
      if (!mode || modeSpeakOnly || myEpoch !== epoch) return;
      log("vad.sox_start", { sessionID, threshold: VAD_THRESHOLD, stopSec: VAD_STOP });
      const file = join(tmpdir(), `opencode-voice-live-${Date.now()}.wav`);
      const proc = spawn(
        "rec",
        [
          "-q",
          "-r",
          "16000",
          "-c",
          "1",
          "-b",
          "16",
          file,
          "silence",
          "1",
          VAD_START,
          VAD_THRESHOLD,
          "1",
          VAD_STOP,
          VAD_THRESHOLD,
          "trim",
          "0",
          String(MAX_UTTERANCE_SEC),
        ],
        { stdio: "ignore" },
      );

      const rec: ActiveRecording = { proc, file };
      vad = rec;

      // Safety net in case sox never exits.
      vadTimer = setTimeout(() => {
        if (vad === rec) {
          try {
            proc.kill("SIGINT");
          } catch {}
        }
      }, MAX_UTTERANCE_SEC * 1000 + 3000);

      proc.once("error", (err) => {
        if (vad === rec) {
          vad = null;
          if (vadTimer) {
            clearTimeout(vadTimer);
            vadTimer = null;
          }
          try {
            unlinkSync(file);
          } catch {}
          context.ui.toast.show({
            message: `Recorder failed: ${err.message} (is sox installed?)`,
            variant: "error",
          });
          disableMode(true);
        }
      });

      proc.once("close", () => {
        if (vad !== rec) return;
        vad = null;
        if (vadTimer) {
          clearTimeout(vadTimer);
          vadTimer = null;
        }
        if (!mode || myEpoch !== epoch) {
          try {
            unlinkSync(file);
          } catch {}
          return;
        }
        void handleUtterance(sessionID, myEpoch, file).catch((err) => {
          context.ui.toast.show({
            message: `Voice error: ${err?.message || err}`,
            variant: "error",
          });
          scheduleListen(sessionID, myEpoch, 1200);
        });
      });
    };

    const scheduleListen = (sessionID: string, myEpoch: number, delay = 0) => {
      if (!mode || modeSpeakOnly || myEpoch !== epoch) return;
      const until = Date.now() + delay;
      resetIdleVad();
      if (helperProc && helperProc.exitCode === null) {
        listenGate = { until, sessionID, epoch: myEpoch };
        return;
      }
      listenGate = null;
      setTimeout(() => {
        if (!mode || modeSpeakOnly || myEpoch !== epoch) return;
        if (helperProc && helperProc.exitCode === null) {
          listenGate = { until, sessionID, epoch: myEpoch };
          return;
        }
        startSoxVad(sessionID, myEpoch);
      }, Math.max(delay, 50));
    };

    const transcribeFile = async (file: string): Promise<string> => {
      const started = Date.now();
      log("stt.start", { file });
      try {
        const out = await curl([
          "-sS",
          "-f",
          "-X",
          "POST",
          `${STT_URL}/v1/audio/transcriptions`,
          "-F",
          `file=@${file}`,
          "-F",
          "model=whisper-1",
          "-F",
          `prompt=${STT_PROMPT}`,
        ]);
        const text = String(JSON.parse(out.toString("utf-8")).text || "").trim();
        log("stt.done", { ms: Date.now() - started, chars: text.length, text: clip(text, 500), noise: noiseReason(text) });
        return text;
      } catch (err: any) {
        log("stt.error", { ms: Date.now() - started, error: String(err?.message || err) }, "error");
        throw err;
      } finally {
        try {
          unlinkSync(file);
        } catch {}
      }
    };

    const armTurnWait = (sessionID: string, myEpoch: number): TurnStream => {
      awaiting = { sessionID, epoch: myEpoch };
      stopResponseTimer();
      responseTimer = setTimeout(() => {
        if (awaiting?.epoch === myEpoch) {
          log("response.timeout", { sessionID, timeoutMs: RESPONSE_TIMEOUT_MS }, "warn");
          awaiting = null;
          stopThinkingCue();
          if (currentStream) {
            currentStream.mode = "silent";
            currentStream.done = true;
            signalStream(currentStream);
            currentStream = null;
          }
          context.ui.toast.show({
            title: "Voice",
            message: "No response yet — listening again",
            variant: "info",
          });
          scheduleListen(sessionID, myEpoch, 200);
        }
      }, RESPONSE_TIMEOUT_MS);

      const stream: TurnStream = {
        sessionID,
        epoch: myEpoch,
        buffer: "",
        queue: [],
        done: false,
        sawText: false,
        assistantID: null,
        partHadDelta: false,
        mode: "speaking",
        wake: null,
      };
      currentStream = stream;
      return stream;
    };

    const submitUtteranceText = async (sessionID: string, myEpoch: number, text: string) => {
      const steer = !!awaiting;
      recentSpoken = [];
      stopIdleListening();
      stopThinkingCue();
      if (currentStream) {
        currentStream.mode = "silent";
        currentStream.done = true;
        currentStream.queue = [];
        signalStream(currentStream);
        currentStream = null;
      }
      stopActivePlayback();
      const stream = armTurnWait(sessionID, myEpoch);

      // Submit the transcript as a prompt.
      const submitStarted = Date.now();
      log("prompt.submit", { sessionID, steer, chars: text.length, text: clip(text, 500) });
      try {
        await sendPrompt(context, sessionID, text);
        log("prompt.submitted", { sessionID, steer, ms: Date.now() - submitStarted });
        if (!mode || myEpoch !== epoch || currentStream !== stream) return;
        let activeStream = stream;
        if (!awaiting || awaiting.sessionID !== sessionID) {
          // The previous execution settled while the steer prompt was being
          // admitted; wait for the run the steer scheduled instead.
          log("prompt.rearm_after_settle", { sessionID, steer });
          stream.mode = "silent";
          stream.done = true;
          stream.queue = [];
          signalStream(stream);
          activeStream = armTurnWait(sessionID, myEpoch);
        }
        if (!modeSilent) startThinkingCue();
        if (awaiting?.sessionID === sessionID) scheduleListen(sessionID, myEpoch, 200);
        if (!mode || myEpoch !== epoch || currentStream !== activeStream) return;
        void runTurnStream(activeStream);
      } catch (err: any) {
        log("prompt.submit_error", { sessionID, ms: Date.now() - submitStarted, error: String(err?.message || err) }, "error");
        if (awaiting?.epoch === myEpoch) awaiting = null;
        stopResponseTimer();
        stopThinkingCue();
        if (currentStream === stream) currentStream = null;
        context.ui.toast.show({
          message: `Failed to submit prompt: ${err?.message || err}`,
          variant: "error",
        });
        scheduleListen(sessionID, myEpoch, 1200);
      }
    };

    const runTurnStream = async (stream: TurnStream) => {
      log("turn.stream_start", { sessionID: stream.sessionID, epoch: stream.epoch }, "debug");
      try {
        while (mode && stream.epoch === epoch && stream.mode === "speaking") {
          if (stream.queue.length === 0) {
            if (stream.done) break;
            await new Promise<void>((resolve) => {
              stream.wake = resolve;
            });
            continue;
          }
          const chunk = stream.queue.shift()!;
          log("turn.chunk", { chars: chunk.length, text: clip(chunk, 300), queued: stream.queue.length }, "debug");
          stopThinkingCue();
          let replay = true;
          while (replay && mode && stream.epoch === epoch && stream.mode === "speaking") {
            replay = false;
            const result = await speakTurnWithBargeIn(chunk, stream.epoch);
            if (!mode || stream.epoch !== epoch) {
              log("turn.aborted", { sessionID: stream.sessionID, phase: "mode_off" }, "debug");
              return;
            }
            if (result.kind === "barge") {
              log("turn.interrupted_new_prompt", { sessionID: stream.sessionID, queuedDropped: stream.queue.length });
              stream.mode = "silent";
              stream.queue = [];
              if (currentStream === stream) currentStream = null;
              await submitUtteranceText(stream.sessionID, stream.epoch, result.text);
              return;
            }
            if (result.kind === "repeat") {
              replay = true;
              continue;
            }
            if (result.kind === "stopped") {
              log("turn.stopped", { sessionID: stream.sessionID, queuedDropped: stream.queue.length });
              stream.mode = "silent";
              stream.queue = [];
              if (currentStream === stream) currentStream = null;
              awaiting = null;
              stopResponseTimer();
              stopThinkingCue();
              scheduleListen(stream.sessionID, stream.epoch, POST_SPEECH_COOLDOWN_MS);
              return;
            }
          }
        }
        if (!mode || stream.epoch !== epoch) return;
        if (stream.mode === "speaking") {
          log("turn.stream_done", { sessionID: stream.sessionID });
          if (currentStream === stream) currentStream = null;
          scheduleListen(stream.sessionID, stream.epoch, POST_SPEECH_COOLDOWN_MS);
        }
      } catch (err: any) {
        log("turn.stream_error", { sessionID: stream.sessionID, error: String(err?.message || err) }, "error");
        if (currentStream === stream) currentStream = null;
        awaiting = null;
        stopResponseTimer();
        stopThinkingCue();
        context.ui.toast.show({
          message: `Voice error: ${err?.message || err}`,
          variant: "error",
        });
        scheduleListen(stream.sessionID, stream.epoch, 1200);
      }
    };

    const dispatchFinalIdleText = async (sessionID: string, myEpoch: number, text: string) => {
      if (!mode || myEpoch !== epoch) return;
      log("utterance.final", { text: clip(text, 500), chars: text.length });
      if (isStopListeningPhrase(text)) {
        log("utterance.stop_listening", { text: clip(text) });
        disableMode();
        return;
      }
      if (isRepeatPhrase(text)) {
        log("utterance.repeat", { text: clip(text), dictation: modeSilent });
        if (modeSilent) {
          scheduleListen(sessionID, myEpoch, 150);
          return;
        }
        await repeatLastResponse(sessionID, myEpoch);
        return;
      }
      if (isStopOnlyPhrase(text)) {
        log("utterance.stop_only", { text: clip(text) });
        scheduleListen(sessionID, myEpoch, 150);
        return;
      }
      context.ui.toast.show({
        title: "Voice",
        message: `Heard: ${text.length > 70 ? text.slice(0, 67) + "…" : text}`,
        variant: "success",
        duration: 2500,
      });
      await submitUtteranceText(sessionID, myEpoch, text);
    };

    const speakAndHandle = async (sessionID: string, myEpoch: number, initialText: string) => {
      let speechText = initialText;
      while (mode && myEpoch === epoch) {
        const result = await speakTurnWithBargeIn(speechText, myEpoch);
        if (!mode || myEpoch !== epoch) return;
        if (result.kind === "barge") {
          log("speech.barge_new_prompt", { text: clip(result.text, 500) });
          await submitUtteranceText(sessionID, myEpoch, result.text);
          return;
        }
        if (result.kind === "repeat") {
          // "repeat": replay the same answer from the start.
          log("speech.repeat", { chars: speechText.length });
          continue;
        }
        // completed / stopped: cooldown so speaker tail / reverb never bleeds into the next utterance.
        scheduleListen(sessionID, myEpoch, POST_SPEECH_COOLDOWN_MS);
        return;
      }
    };

    const repeatLastResponse = async (sessionID: string, myEpoch: number) => {
      const last = await fetchLastAssistant(context, sessionID);
      if (!mode || myEpoch !== epoch) return;
      if (!last) {
        log("repeat.nothing", { sessionID });
        context.ui.toast.show({ title: "Voice", message: "Nothing to repeat", variant: "info" });
        scheduleListen(sessionID, myEpoch, 200);
        return;
      }
      lastSpokenId = last.id;
      log("repeat.speak", { sessionID, chars: last.text.length });
      await speakAndHandle(sessionID, myEpoch, last.text);
    };

    const handleUtterance = async (sessionID: string, myEpoch: number, file: string) => {
      context.ui.toast.show({
        title: "Voice",
        message: "Transcribing…",
        variant: "info",
        duration: 1500,
      });

      let text = await transcribeFile(file);

      if (!mode || myEpoch !== epoch) return;
      if (!text || noiseReason(text)) {
        // Silence/noise/phantom only — keep listening.
        log("utterance.dropped", { reason: !text ? "empty" : noiseReason(text), text: clip(text) });
        scheduleListen(sessionID, myEpoch, 150);
        return;
      }
      log("utterance.heard", { text: clip(text, 500), chars: text.length, pendingForm: !!pendingForm });

      // A question form is waiting for an answer: interpret this as the answer.
      if (pendingForm && pendingForm.sessionID === sessionID && pendingForm.epoch === myEpoch) {
        context.ui.toast.show({
          title: "Voice",
          message: `Heard: ${text.length > 70 ? text.slice(0, 67) + "…" : text}`,
          variant: "success",
          duration: 2500,
        });
        await submitFormAnswerText(pendingForm, text);
        return;
      }

      // Join the rest of a phrase that was cut off at a pause.
      if (fragment) {
        if (
          fragment.sessionID === sessionID &&
          fragment.epoch === myEpoch &&
          Date.now() - fragment.at < 4 * fragment.wait
        ) {
          if (SHORT_ANSWER_RE.test(text) || CORRECTION_RE.test(text)) {
            log("fragment.drop", { text: clip(text) }, "debug");
            clearFragment();
          } else {
            const gap = Date.now() - fragment.at;
            const prevWaitMs = fragmentWaitMs;
            fragmentWaitMs = Math.min(3000, Math.max(1000, 0.7 * fragmentWaitMs + 0.3 * (gap + 500)));
            const merged = `${fragment.text.replace(/[\s,.…-]+$/, "")} ${text}`;
            log("fragment.merge", {
              gapMs: gap,
              prevWaitMs,
              nextWaitMs: fragmentWaitMs,
              text: clip(merged, 500),
            });
            text = merged;
            clearFragment();
          }
        } else {
          log("fragment.expired", { text: clip(fragment.text) }, "debug");
          clearFragment();
        }
      }

      if (isUnfinished(text)) {
        const wait = fragmentWaitMs;
        log("fragment.wait", { waitMs: wait, text: clip(text, 300) });
        fragment = { text, at: Date.now(), wait, sessionID, epoch: myEpoch };
        if (fragmentTimer) clearTimeout(fragmentTimer);
        fragmentTimer = setTimeout(() => {
          const f = fragment;
          if (!f || f.text !== text || f.sessionID !== sessionID || f.epoch !== myEpoch) return;
          clearFragment();
          if (!mode || myEpoch !== epoch) return;
          stopIdleListening();
          stopListening();
          void dispatchFinalIdleText(sessionID, myEpoch, f.text).catch((err) => {
            log("fragment.handle_error", { error: String(err?.message || err) }, "error");
            context.ui.toast.show({
              message: `Voice error: ${err?.message || err}`,
              variant: "error",
            });
            scheduleListen(sessionID, myEpoch, 1200);
          });
        }, wait);
        // Keep listening so the user can finish the thought.
        scheduleListen(sessionID, myEpoch, 100);
        return;
      }

      await dispatchFinalIdleText(sessionID, myEpoch, text);
    };

    const speakTurnWithBargeIn = async (
      text: string,
      myEpoch: number,
      purpose: "answer" | "question" = "answer",
      isCancelled?: () => boolean,
    ): Promise<SpeakResult> => {
      stopThinkingCue();
      // Idle listening pauses during speech; barge-in takes over while playing.
      stopIdleListening();
      recentSpoken.push(text);
      if (recentSpoken.length > 3) recentSpoken.shift();
      context.ui.toast.show({
        title: "Voice",
        message: "Speaking…",
        variant: "success",
        duration: 1500,
      });

      // Kokoro WAV is 24 kHz mono 16-bit — matches the AEC helper player format.
      const tempFile = join(tmpdir(), `opencode-tts-${Date.now()}.wav`);
      const voice = process.env.KNET_VOICE || "af_heart";
      const body = JSON.stringify({
        model: "kokoro",
        input: text.slice(0, 5000),
        voice,
        response_format: "wav",
      });
      const ttsStarted = Date.now();
      log("tts.start", { purpose, chars: text.length, voice, text: clip(text, 300) });

      try {
        await curl(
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
            "-o",
            tempFile,
          ],
          60000,
        );
        let bytes = 0;
        try {
          bytes = statSync(tempFile).size;
        } catch {}
        log("tts.done", { purpose, ms: Date.now() - ttsStarted, bytes });
      } catch (err: any) {
        log("tts.error", { purpose, ms: Date.now() - ttsStarted, error: String(err?.message || err) }, "error");
        if (myEpoch === epoch) {
          context.ui.toast.show({
            message: `TTS failed: ${err?.message || err}`,
            variant: "error",
          });
        }
        return { kind: "completed" };
      }

      if (!mode || myEpoch !== epoch || isCancelled?.()) {
        try {
          unlinkSync(tempFile);
        } catch {}
        return { kind: "completed" };
      }

      let proc: ReturnType<typeof spawn>;
      try {
        proc = await ensureHelper();
      } catch (err: any) {
        // Fallback: plain playback without barge-in.
        log("play.helper_fallback", { purpose, error: String(err?.message || err) }, "warn");
        context.ui.toast.show({
          message: `Echo-cancel helper unavailable (${err?.message || err}); playing without barge-in`,
          variant: "warning",
          duration: 3000,
        });
        if (!mode || myEpoch !== epoch || isCancelled?.()) {
          try {
            unlinkSync(tempFile);
          } catch {}
          return { kind: "completed" };
        }
        try {
          proc = spawn("afplay", [tempFile], { stdio: "ignore" });
        } catch {
          try {
            unlinkSync(tempFile);
          } catch {}
          return { kind: "completed" };
        }
        await new Promise<void>((resolve) => {
          proc.once("close", () => resolve());
          proc.once("error", () => resolve());
        });
        try {
          unlinkSync(tempFile);
        } catch {}
        return { kind: "completed" };
      }

      if (!mode || myEpoch !== epoch || isCancelled?.()) {
        try {
          unlinkSync(tempFile);
        } catch {}
        return { kind: "completed" };
      }

      return await new Promise<SpeakResult>((resolve) => {
        let settled = false;
        const playStarted = Date.now();
        const timer = setTimeout(() => {
          if (!settled && activePlay?.file === tempFile) {
            log("play.timeout", { purpose, elapsedMs: Date.now() - playStarted, phase: activePlay.phase }, "warn");
            try {
              helperProc?.stdin?.write("stop\n");
            } catch {}
            resolveActivePlay(activePlay, null);
          }
        }, 180000);

        const entry: ActivePlay = {
          file: tempFile,
          startedAt: Date.now(),
          phase: "playing",
          purpose,
          text,
          echoFloor: 0,
          echoP90: 0,
          rmsWindow: [],
          peakRms: 0,
          triggerRms: 0,
          above: 0,
          ring: [],
          utter: [],
          silentMs: 0,
          totalMs: 0,
          resolve: (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const final = result ?? { kind: "completed" };
            log("play.end", {
              purpose,
              kind: final.kind,
              elapsedMs: Date.now() - playStarted,
              echoFloor: +entry.echoFloor.toFixed(4),
              p90: +entry.echoP90.toFixed(4),
              peakRms: +entry.peakRms.toFixed(4),
            });
            resolve(final);
          },
        };
        activePlay = entry;
        log("play.start", { purpose, chars: text.length, ttsMs: Date.now() - ttsStarted, text: clip(text, 300) });
        try {
          proc.stdin?.write(`play ${tempFile}\n`);
        } catch {
          resolveActivePlay(entry, null);
        }
      });
    };

    const speakOnlySay = async (myEpoch: number, turn: number, text: string): Promise<void> => {
      if (!mode || !modeSpeakOnly || myEpoch !== epoch || speakOnlyTurn !== turn) return;
      const tempFile = join(tmpdir(), `opencode-tts-speak-${Date.now()}.wav`);
      const voice = process.env.KNET_VOICE || "af_heart";
      const body = JSON.stringify({
        model: "kokoro",
        input: text.slice(0, 5000),
        voice,
        response_format: "wav",
      });
      const ttsStarted = Date.now();
      log("tts.start", { purpose: "speak-only", chars: text.length, voice, text: clip(text, 300) });
      try {
        await curl(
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
            "-o",
            tempFile,
          ],
          60000,
        );
        let bytes = 0;
        try {
          bytes = statSync(tempFile).size;
        } catch {}
        log("tts.done", { purpose: "speak-only", ms: Date.now() - ttsStarted, bytes });
      } catch (err: any) {
        log("tts.error", { purpose: "speak-only", ms: Date.now() - ttsStarted, error: String(err?.message || err) }, "error");
        try {
          unlinkSync(tempFile);
        } catch {}
        if (mode && modeSpeakOnly && myEpoch === epoch && speakOnlyTurn === turn) {
          context.ui.toast.show({
            message: `TTS failed: ${err?.message || err}`,
            variant: "error",
          });
        }
        return;
      }

      if (!mode || !modeSpeakOnly || myEpoch !== epoch || speakOnlyTurn !== turn) {
        try {
          unlinkSync(tempFile);
        } catch {}
        return;
      }

      context.ui.toast.show({
        title: "Voice",
        message: "Speaking…",
        variant: "success",
        duration: 1500,
      });
      const playStarted = Date.now();
      log("play.start", { purpose: "speak-only", chars: text.length, ttsMs: Date.now() - ttsStarted, text: clip(text, 300) });
      await new Promise<void>((resolve) => {
        let done = false;
        let proc: ReturnType<typeof spawn>;
        try {
          proc = spawn("afplay", [tempFile], { stdio: "ignore" });
        } catch (err: any) {
          log("play.error", { purpose: "speak-only", error: String(err?.message || err) }, "error");
          try {
            unlinkSync(tempFile);
          } catch {}
          resolve();
          return;
        }
        const finish = (kind: string, error?: string) => {
          if (done) return;
          done = true;
          if (speakOnlyPlayer === proc) speakOnlyPlayer = null;
          log("play.end", {
            purpose: "speak-only",
            kind,
            elapsedMs: Date.now() - playStarted,
            ...(error ? { error } : {}),
          });
          try {
            unlinkSync(tempFile);
          } catch {}
          resolve();
        };
        speakOnlyPlayer = proc;
        proc.once("close", () => finish("completed"));
        proc.once("error", (err) => finish("error", err.message));
      });
    };

    const speakOnlySpeakResponse = async (sessionID: string, myEpoch: number, turn: number) => {
      const started = Date.now();
      let found: { id: string; text: string } | null = null;
      for (let attempt = 0; attempt < 16; attempt++) {
        if (!mode || !modeSpeakOnly || myEpoch !== epoch || speakOnlyTurn !== turn) return;
        found = await fetchLastAssistant(context, sessionID);
        if (found && found.id !== lastSpokenId) break;
        await delay(150);
      }
      if (!mode || !modeSpeakOnly || myEpoch !== epoch || speakOnlyTurn !== turn) return;
      if (!found || found.id === lastSpokenId) {
        log("speak_only.no_response", { sessionID, ms: Date.now() - started });
        return;
      }
      lastSpokenId = found.id;
      const text = found.text.trim();
      log("speak_only.response", { sessionID, ms: Date.now() - started, chars: text.length, text: clip(text, 500) });
      if (!text) return;
      for (const chunk of splitFinalAnswer(text)) {
        if (!mode || !modeSpeakOnly || myEpoch !== epoch || speakOnlyTurn !== turn) return;
        await speakOnlySay(myEpoch, turn, chunk);
      }
      log("speak_only.done", { sessionID, ms: Date.now() - started });
    };

    const toggleVoiceMode = async (kind: VoiceModeKind) => {
      if (mode) {
        if (modeKind() === kind) {
          disableMode();
          return;
        }
        disableMode(true);
      }

      const sessionID = await ensureSessionID(context);
      if (!sessionID) {
        log("mode.on_failed", { reason: "no_session" }, "warn");
        context.ui.toast.show({ message: "No active session", variant: "error" });
        return;
      }

      // For speak-only, snapshot the latest assistant message before enabling
      // so an immediate typed turn is never mistaken for history.
      const lastBefore = kind === "speak-only" ? await fetchLastAssistant(context, sessionID) : null;

      mode = true;
      modeSilent = kind === "dictation";
      modeSpeakOnly = kind === "speak-only";
      speakOnlySessionID = modeSpeakOnly ? sessionID : null;
      speakOnlyTurn++;
      epoch++;
      const myEpoch = epoch;
      setModeOn(true);
      setDictationOn(modeSilent);
      setSpeakOnlyOn(modeSpeakOnly);
      log("mode.on", { sessionID, epoch: myEpoch, mode: kind, dictation: modeSilent });

      if (modeSpeakOnly) {
        if (lastBefore) lastSpokenId = lastBefore.id;
      } else {
        // Remember the latest assistant message so we never re-speak history.
        void fetchLastAssistant(context, sessionID).then((last) => {
          if (myEpoch === epoch && last) lastSpokenId = last.id;
        });
      }

      if (kind === "speak-only") {
        context.ui.toast.show({
          title: "Voice",
          message: "Speak-only mode ON — replies are spoken, mic off (Ctrl+Alt+S to stop)",
          variant: "success",
          duration: 3000,
        });
        return;
      }

      context.ui.toast.show({
        title: "Voice",
        message:
          kind === "dictation"
            ? "Dictation mode ON — listening, replies stay on screen (Ctrl+Alt+D to stop)"
            : "Voice mode ON — listening (Ctrl+Alt+V to stop)",
        variant: "success",
        duration: 3000,
      });
      // Start the AEC helper (mic stream + playback + barge-in); idle VAD runs on its stream.
      void ensureHelper()
        .then(() => {
          if (mode && myEpoch === epoch) {
            log("mode.listening", { sessionID, via: "aec-helper" });
            scheduleListen(sessionID, myEpoch, 0);
          }
        })
        .catch((err) => {
          log("mode.helper_unavailable", { error: String(err?.message || err), fallback: "sox" }, "warn");
          console.warn(`[knet.voice] aec helper unavailable: ${err?.message || err}`);
          if (mode && myEpoch === epoch) startSoxVad(sessionID, myEpoch);
        });
    };

    async function replyPendingForm(form: PendingForm) {
      const input = { sessionID: form.sessionID, formID: form.id, answer: form.answers };
      const location = context.location ?? context.data?.location?.default?.();
      try {
        const dataReply = context.data?.session?.form?.reply;
        if (typeof dataReply === "function") {
          await dataReply(input, location);
        } else if (context.client?.session?.form?.reply) {
          await context.client.session.form.reply(input);
        } else {
          throw new Error("form.reply unavailable in this OpenCode version");
        }
      } catch (err: any) {
        log("form.reply_error", { formID: form.id, error: String(err?.message || err) }, "error");
        context.ui.toast.show({
          title: "Voice",
          message: `Form reply failed: ${err?.message || err}`,
          variant: "error",
        });
        scheduleListen(form.sessionID, form.epoch, 300);
        return;
      }
      log("form.reply", { formID: form.id, sessionID: form.sessionID, answers: form.answers });
      pendingForm = null;
      const shown = Object.values(form.answers)
        .map((v) => (Array.isArray(v) ? v.join(", ") : String(v)))
        .join("; ");
      context.ui.toast.show({
        title: "Voice",
        message: `Answered: ${shown}`,
        variant: "success",
        duration: 2500,
      });
      // The model continues after the tool answer; cue if it takes a while.
      startThinkingCue();
      if (mode && !modeSpeakOnly) scheduleListen(form.sessionID, form.epoch, 150);
    }

    async function askCurrentFormField(form: PendingForm) {
      if (!mode || form.epoch !== epoch || pendingForm !== form) return;
      const field = form.fields[form.index];
      if (!field) {
        await replyPendingForm(form);
        return;
      }
      const speech = formFieldSpeech(field);
      if (!speech) {
        await replyPendingForm(form);
        return;
      }
      log("form.ask", {
        formID: form.id,
        index: form.index,
        fieldKey: field.key,
        options: Array.isArray(field.options) ? field.options.length : 0,
        speech: clip(speech, 500),
      });
      stopIdleListening();
      while (mode && form.epoch === epoch && pendingForm === form) {
        const result = await speakTurnWithBargeIn(
          speech,
          form.epoch,
          "question",
          () => !mode || form.epoch !== epoch || pendingForm !== form,
        );
        if (!mode || form.epoch !== epoch || pendingForm !== form) return;
        if (result.kind === "barge") {
          await submitFormAnswerText(form, result.text);
          return;
        }
        if (result.kind === "repeat") continue;
        if (result.kind === "completed" || result.kind === "stopped") {
          // Finished (or stopped) reading: listen for the spoken answer.
          scheduleListen(form.sessionID, form.epoch, 250);
          return;
        }
      }
    }

    async function submitFormAnswerText(form: PendingForm, rawText: string) {
      if (!mode || form.epoch !== epoch || pendingForm !== form) return;
      const text = rawText.trim();
      log("form.answer_text", { formID: form.id, index: form.index, text: clip(text, 500) });
      if (!text || noiseReason(text)) {
        log("form.answer_noise", { formID: form.id, reason: !text ? "empty" : noiseReason(text) });
        scheduleListen(form.sessionID, form.epoch, 200);
        return;
      }
      if (isStopListeningPhrase(text)) {
        disableMode();
        return;
      }
      const field = form.fields[form.index];
      if (!field) {
        await replyPendingForm(form);
        return;
      }
      const key = String(field.key ?? `q${form.index}`);
      const type = String(field.type ?? "string");
      let value: any = undefined;
      let label = "";

      const opt = pickFormOption(text, field);
      if (opt) {
        value = type === "multiselect" ? [opt.value] : opt.value;
        label = opt.label;
      } else if (type === "boolean") {
        const norm = normalizeSpeech(text);
        if (/^(yes|yeah|yep|true|ok|okay|sure)\b/.test(norm)) {
          value = true;
          label = "Yes";
        } else if (/^(no|nope|false)\b/.test(norm)) {
          value = false;
          label = "No";
        }
      }

      if (value === undefined) {
        const hasOptions = Array.isArray(field.options) && field.options.length > 0;
        if (hasOptions && field.custom === false) {
          log("form.answer_invalid", { formID: form.id, key, text: clip(text), options: field.options.length }, "warn");
          context.ui.toast.show({
            title: "Voice",
            message: "Please say one of the options",
            variant: "info",
            duration: 2500,
          });
          await askCurrentFormField(form);
          return;
        }
        value = text;
        label = text;
      }

      log("form.answer", { formID: form.id, key, label: clip(label, 200), matchedOption: !!opt, custom: value === text });
      form.answers[key] = value;
      context.ui.toast.show({
        title: "Voice",
        message: `Answer: ${label}`,
        variant: "success",
        duration: 2000,
      });
      form.index++;
      if (form.index < form.fields.length) {
        await askCurrentFormField(form);
        return;
      }
      await replyPendingForm(form);
    }

    const onFormCreated = (event: any) => {
      const d = event?.data ?? event;
      const form = d?.form;
      if (!mode || modeSilent || modeSpeakOnly || !form) return;
      if (form.metadata?.kind !== "question") return;
      const sessionID = String(form.sessionID ?? "");
      if (!sessionID) return;
      if (awaiting?.sessionID !== sessionID && currentStream?.sessionID !== sessionID) return;
      if (pendingForm && pendingForm.id === String(form.id)) return;
      pendingForm = {
        id: String(form.id),
        sessionID,
        fields: Array.isArray(form.fields) ? form.fields : [],
        index: 0,
        answers: {},
        epoch,
      };
      log("form.created", {
        formID: String(form.id),
        sessionID,
        title: form.title,
        kind: form.metadata?.kind,
        fields: pendingForm.fields.map((f: any) => ({
          key: f?.key,
          type: f?.type,
          title: f?.title,
          options: Array.isArray(f?.options) ? f.options.length : 0,
          custom: f?.custom,
        })),
      });
      stopThinkingCue();
      stopIdleListening();
      context.ui.toast.show({
        title: "Voice",
        message: "Question — say the option number or its name",
        variant: "info",
        duration: 2500,
      });
      void askCurrentFormField(pendingForm).catch((err) => {
        log("form.error", { formID: String(form.id), error: String(err?.message || err) }, "error");
        context.ui.toast.show({
          title: "Voice",
          message: `Question error: ${err?.message || err}`,
          variant: "error",
        });
        pendingForm = null;
        scheduleListen(sessionID, epoch, 1200);
      });
    };

    const onFormSettled = (event: any) => {
      const d = event?.data ?? event;
      const id = d?.id ?? d?.formID;
      if (pendingForm && id !== undefined && String(id) === pendingForm.id) {
        log("form.settled", { formID: String(id), by: "external_or_event" });
        pendingForm = null;
        stopIdleListening();
        // The user pressed a TUI button (or otherwise replied outside voice): stop
        // reading the question aloud right away instead of letting it finish.
        if (activePlay) {
          log("form.settled_stop_playback", { purpose: activePlay.purpose });
          stopActivePlayback();
        }
      }
    };

    const streamEligible = (d: any): TurnStream | null => {
      const s = currentStream;
      if (!mode || modeSilent || modeSpeakOnly || !s || s.mode !== "speaking" || s.epoch !== epoch) return null;
      if (d?.sessionID && d.sessionID !== s.sessionID) return null;
      return s;
    };

    const onTextStarted = (event: any) => {
      if (!STREAM_SPEECH) return;
      const d = event?.data ?? event;
      const s = streamEligible(d);
      if (!s || !d?.assistantMessageID) return;
      s.assistantID = String(d.assistantMessageID);
      s.partHadDelta = false;
      s.sawText = true;
      lastSpokenId = s.assistantID;
      log("stream.text_started", { sessionID: s.sessionID, assistantMessageID: s.assistantID }, "debug");
    };

    const onTextDelta = (event: any) => {
      if (!STREAM_SPEECH) return;
      const d = event?.data ?? event;
      const s = streamEligible(d);
      if (!s || !d?.assistantMessageID) return;
      if (String(d.assistantMessageID) !== s.assistantID) return;
      const delta = typeof d.delta === "string" ? d.delta : "";
      if (!delta) return;
      s.sawText = true;
      s.partHadDelta = true;
      s.buffer += delta;
      extractSpeechChunks(s);
      signalStream(s);
    };

    const onTextEnded = (event: any) => {
      if (!STREAM_SPEECH) return;
      const d = event?.data ?? event;
      const s = streamEligible(d);
      if (!s || !d?.assistantMessageID) return;
      if (String(d.assistantMessageID) !== s.assistantID) return;
      if (!s.partHadDelta && typeof d.text === "string" && d.text.trim()) {
        s.sawText = true;
        s.buffer += d.text;
        extractSpeechChunks(s);
        signalStream(s);
      }
      log("stream.text_ended", { sessionID: s.sessionID, chars: typeof d.text === "string" ? d.text.length : 0, hadDelta: s.partHadDelta }, "debug");
      s.assistantID = null;
    };

    const onTurnEnd = (event: any) => {
      const sessionID = event?.data?.sessionID;
      if (mode && modeSpeakOnly) {
        if (!sessionID) return;
        const target = currentSessionID(context) || speakOnlySessionID;
        if (sessionID !== target) return;
        const myEpoch = epoch;
        const turn = ++speakOnlyTurn;
        stopSpeakOnlyPlayback();
        log("speak_only.turn_end", { sessionID, eventType: event?.type, turn });
        void speakOnlySpeakResponse(sessionID, myEpoch, turn).catch((err: any) => {
          log("speak_only.error", { sessionID, error: String(err?.message || err) }, "error");
          if (mode && modeSpeakOnly && myEpoch === epoch) {
            context.ui.toast.show({
              message: `Voice error: ${err?.message || err}`,
              variant: "error",
            });
          }
        });
        return;
      }
      if (!mode || !awaiting || awaiting.sessionID !== sessionID) return;
      const turn = awaiting;
      awaiting = null;
      stopResponseTimer();
      stopThinkingCue();
      const stream = currentStream;
      log("turn.execution_end", {
        eventType: event?.type,
        sessionID,
        sawText: stream?.sawText ?? false,
        queue: stream?.queue.length ?? 0,
        activePlay: activePlay ? { purpose: activePlay.purpose, phase: activePlay.phase } : null,
      });
      if (!stream || stream.sessionID !== sessionID || stream.epoch !== turn.epoch || stream.mode !== "speaking") {
        if (!activePlay) scheduleListen(turn.sessionID, turn.epoch, POST_SPEECH_COOLDOWN_MS);
        return;
      }
      if (modeSilent) {
        // Dictation mode: leave the reply on screen; just keep listening.
        log("turn.silent_mode", { sessionID });
        stream.done = true;
        stream.queue = [];
        signalStream(stream);
        return;
      }
      if (stream.sawText) {
        flushSpeechChunks(stream);
        stream.done = true;
        signalStream(stream);
        return;
      }
      // Final-answer-only (default) or providers without text events: fetch the
      // final assistant message once the turn settles and speak only its answer.
      void (async () => {
        const fallbackStarted = Date.now();
        let found: { id: string; text: string } | null = null;
        for (let attempt = 0; attempt < 16; attempt++) {
          if (!mode || turn.epoch !== epoch || currentStream !== stream || stream.mode !== "speaking") return;
          found = await fetchLastAssistant(context, sessionID);
          if (found && found.id !== lastSpokenId) break;
          await delay(150);
        }
        if (!mode || turn.epoch !== epoch || currentStream !== stream || stream.mode !== "speaking") return;
        log("turn.final_fetch", {
          sessionID,
          ms: Date.now() - fallbackStarted,
          foundID: found?.id ?? null,
          newMessage: !!found && found.id !== lastSpokenId,
          chars: found?.text.length ?? 0,
          text: clip(found?.text ?? "", 500),
        });
        if (found && found.id !== lastSpokenId) {
          lastSpokenId = found.id;
          stream.sawText = true;
          if (STREAM_SPEECH) {
            stream.buffer += found.text;
            extractSpeechChunks(stream);
          } else {
            // Final-only mode: speak the whole answer as one (or a few)
            // TTS call(s) so there are no inter-sentence playback gaps.
            for (const chunk of splitFinalAnswer(found.text)) stream.queue.push(chunk);
          }
        }
        flushSpeechChunks(stream);
        stream.done = true;
        signalStream(stream);
      })().catch((err: any) => {
        log("turn.final_fetch_error", { sessionID, error: String(err?.message || err) }, "error");
        if (currentStream === stream) currentStream = null;
        context.ui.toast.show({
          message: `Voice error: ${err?.message || err}`,
          variant: "error",
        });
        scheduleListen(sessionID, turn.epoch, 1200);
      });
    };

    const unsubs = (
      [
        ["session.execution.succeeded", onTurnEnd],
        ["session.execution.failed", onTurnEnd],
        ["session.execution.interrupted", onTurnEnd],
        ["session.text.started", onTextStarted],
        ["session.text.delta", onTextDelta],
        ["session.text.ended", onTextEnded],
        ["form.created", onFormCreated],
        ["form.replied", onFormSettled],
        ["form.cancelled", onFormSettled],
      ] as [string, (event: any) => void][]
    ).map(([name, handler]) => {
      try {
        return context.data.on(name, handler);
      } catch (err: any) {
        log("events.subscribe_error", { event: name, error: String(err?.message || err) }, "warn");
        return () => {};
      }
    });

    // Register voice commands
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "knet.voice.check",
          title: "Check voice services",
          group: "Voice",
          bind: "ctrl+shift+v",
          palette: true,
          slash: { name: "voice", aliases: ["v"], arguments: false },
          run: async () => {
            try {
              const health = await checkHealth();
              log("health.check", health, health.stt && health.tts ? "info" : "warn");
              context.ui.toast.show({
                title: "Voice",
                message: `STT: ${health.stt ? "✓ up" : "✗ down"} · TTS: ${health.tts ? "✓ up" : "✗ down"}`,
                variant: health.stt && health.tts ? "success" : "error",
                duration: 5000,
              });
            } catch (err: any) {
              log("health.error", { error: String(err?.message || err) }, "error");
              context.ui.toast.show({
                message: `Voice check failed: ${err}`,
                variant: "error",
              });
            }
          },
        },
        {
          id: "knet.voice.record",
          title: "Record and transcribe voice prompt",
          group: "Voice",
          bind: "ctrl+shift+r",
          palette: true,
          run: async () => {
            if (mode) {
              context.ui.toast.show({
                message: `${modeKind() === "speak-only" ? "Speak-only" : modeKind() === "dictation" ? "Dictation" : "Voice"} mode is active — turn it off first`,
                variant: "info",
              });
              return;
            }
            try {
              if (recording) {
                await finishRecording(context, recording);
                recording = null;
              } else {
                recording = await startRecording(context);
              }
            } catch (err: any) {
              log("ptt.command_error", { error: String(err?.message || err) }, "error");
              recording = null;
              context.ui.toast.show({
                message: `Voice recording failed: ${err}`,
                variant: "error",
              });
            }
          },
        },
        {
          id: "knet.voice.speak",
          title: "Speak last response",
          group: "Voice",
          bind: "ctrl+shift+s",
          palette: true,
          run: async () => {
            try {
              await speakLastResponse(context);
            } catch (err: any) {
              log("speak_last.error", { error: String(err?.message || err) }, "error");
              context.ui.toast.show({
                message: `Speech failed: ${err}`,
                variant: "error",
              });
            }
          },
        },
        {
          id: "knet.voice.mode",
          title: "Toggle persistent voice mode",
          group: "Voice",
          bind: "ctrl+alt+v",
          palette: true,
          slash: { name: "voice-mode", aliases: ["vm"], arguments: false },
          run: async () => {
            await toggleVoiceMode("full");
          },
        },
        {
          id: "knet.voice.dictate",
          title: "Toggle voice dictation mode (replies not spoken)",
          group: "Voice",
          bind: "ctrl+alt+d",
          palette: true,
          slash: { name: "voice-dictation", aliases: ["vd", "dictation"], arguments: false },
          run: async () => {
            await toggleVoiceMode("dictation");
          },
        },
        {
          id: "knet.voice.speak-only",
          title: "Toggle speak-only mode (replies spoken, mic off)",
          group: "Voice",
          bind: "ctrl+alt+s",
          palette: true,
          slash: { name: "voice-speak", aliases: ["vs", "speak-only"], arguments: false },
          run: async () => {
            await toggleVoiceMode("speak-only");
          },
        },
      ],
    }));

    // Add voice status to footer
    const slotUnregister = context.ui.slot({
      append: "home.footer.status",
      render: () => {
        return (
          <text fg={modeOn() ? "#5fd75f" : context.theme.text.muted}>
            {" "}
            {modeOn()
              ? speakOnlyOn()
                ? "🔊 Speak-only ON (Ctrl+Alt+S to stop)"
                : dictationOn()
                  ? "🎙 Dictation ON (Ctrl+Alt+D to stop)"
                  : "🎙 Voice mode ON (Ctrl+Alt+V to stop)"
              : "🎤 Voice (Ctrl+Shift+R)"}
          </text>
        );
      },
    });

    // Cleanup
    return () => {
      disableMode(true);
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {}
      }
      if (recording) {
        try {
          recording.proc.kill("SIGKILL");
        } catch {}
        try {
          unlinkSync(recording.file);
        } catch {}
        recording = null;
      }
      slotUnregister();
    };
  },
});


function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function sendPrompt(context: any, sessionID: string, text: string) {
  const session = context.client?.session;
  if (!session || typeof session.prompt !== "function") {
    throw new Error("client.session.prompt is unavailable in this OpenCode version");
  }
  const result = await session.prompt({ sessionID, text, delivery: "steer" });
  if (result && typeof result === "object" && "error" in result && result.error) {
    const err = result.error as any;
    throw new Error(err.message || JSON.stringify(err));
  }
  return result;
}

function curl(args: string[], timeout = 30000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "curl",
      args,
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.toString("utf-8")?.trim() || err.message;
          reject(new Error(detail));
          return;
        }
        resolve(stdout as Buffer);
      },
    );
  });
}

async function checkHealth(): Promise<{ stt: boolean; tts: boolean }> {
  const [stt, tts] = await Promise.allSettled([
    curl(["-sS", "-f", "--max-time", "4", `${STT_URL}/health`], 6000),
    curl(["-sS", "-f", "--max-time", "4", `${TTS_URL}/v1/audio/voices`], 6000),
  ]);
  return { stt: stt.status === "fulfilled", tts: tts.status === "fulfilled" };
}

async function startRecording(context: any): Promise<ActiveRecording | null> {
  const file = join(tmpdir(), `opencode-voice-${Date.now()}.wav`);
  log("ptt.start", { file });
  const proc = spawn("rec", ["-q", "-r", "16000", "-c", "1", "-b", "16", file], {
    stdio: "ignore",
  });

  try {
    await new Promise<void>((resolve, reject) => {
      proc.once("spawn", () => resolve());
      proc.once("error", (err) => reject(err));
    });
  } catch (err: any) {
    log("ptt.recorder_error", { error: String(err?.message || err) }, "error");
    try {
      unlinkSync(file);
    } catch {}
    context.ui.toast.show({
      message: `Recorder failed: ${err?.message || err} (is sox installed?)`,
      variant: "error",
    });
    return null;
  }

  context.ui.toast.show({
    title: "Voice",
    message: "Recording… press Ctrl+Shift+R again to stop",
    variant: "info",
    duration: 4000,
  });

  return { proc, file };
}

async function finishRecording(context: any, rec: ActiveRecording) {
  const closed = new Promise<void>((resolve) => {
    if (rec.proc.exitCode !== null || rec.proc.killed) return resolve();
    rec.proc.once("close", () => resolve());
  });
  try {
    rec.proc.kill("SIGINT");
  } catch {}
  await closed;

  context.ui.toast.show({
    title: "Voice",
    message: "Transcribing…",
    variant: "info",
    duration: 2000,
  });

  try {
    const sttStarted = Date.now();
    log("ptt.transcribe_start", { file: rec.file });
    const out = await curl([
      "-sS",
      "-f",
      "-X",
      "POST",
      `${STT_URL}/v1/audio/transcriptions`,
      "-F",
      `file=@${rec.file}`,
      "-F",
      "model=whisper-1",
      "-F",
      `prompt=${STT_PROMPT}`,
    ]);
    const text = String(JSON.parse(out.toString("utf-8")).text || "").trim();
    log("ptt.transcribe_done", { ms: Date.now() - sttStarted, chars: text.length, text: clip(text, 500), noise: noiseReason(text) });

    if (!text || noiseReason(text)) {
      log("ptt.dropped", { reason: !text ? "empty" : noiseReason(text), text: clip(text) });
      context.ui.toast.show({ message: "No speech detected", variant: "info" });
      return;
    }

    const sessionID = await ensureSessionID(context);
    if (!sessionID) {
      log("ptt.no_session", {}, "warn");
      context.ui.toast.show({ message: "No active session", variant: "error" });
      return;
    }

    log("ptt.submit", { sessionID, text: clip(text, 500) });
    await sendPrompt(context, sessionID, text);
    context.ui.toast.show({
      title: "Voice",
      message: `Heard: ${text.length > 60 ? text.slice(0, 57) + "…" : text}`,
      variant: "success",
      duration: 3000,
    });
  } catch (err: any) {
    log("ptt.error", { error: String(err?.message || err) }, "error");
    throw err;
  } finally {
    try {
      unlinkSync(rec.file);
    } catch {}
  }
}

function currentSessionID(context: any): string | undefined {
  try {
    const route = context.ui.router.current();
    // v2 route shape: { type: "session", sessionID } (plus legacy name/params shapes)
    if (route?.type === "session" && route.sessionID) return route.sessionID;
    if (route?.name === "session" && route.params?.sessionID) return route.params.sessionID;
    if (route?.sessionID) return route.sessionID;
  } catch {}
  return undefined;
}

async function ensureSessionID(context: any): Promise<string | undefined> {
  const existing = currentSessionID(context);
  if (existing) return existing;

  // On the home screen or any non-session route, create a session and open it.
  try {
    const create = context.client?.session?.create;
    if (typeof create === "function") {
      const loc =
        (context.location?.directory ? context.location : undefined) ??
        context.data?.location?.default?.() ??
        undefined;
      const body: any = {};
      if (loc?.directory) body.location = { directory: loc.directory };
      const result = await create.call(context.client.session, body);
      const session = result?.data ?? result;
      const id = session?.id;
      if (id) {
        try {
          context.ui.router.navigate({ type: "session", sessionID: id });
        } catch {}
        return id;
      }
    }
  } catch {}

  try {
    const sessions = context.data.session.list();
    if (Array.isArray(sessions) && sessions[0]?.id) return sessions[0].id;
  } catch {}
  return undefined;
}

function isAssistantMessage(message: any): boolean {
  return (
    message?.type === "assistant" ||
    message?.role === "assistant" ||
    message?.info?.role === "assistant"
  );
}

function stripReasoning(text: string): string {
  return text
    .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(?:think|thinking|reasoning)>/gi, "")
    .trim();
}

// Text parts that make up the final answer: everything after the last tool
// part. Pre-tool commentary ("Let me check…") and reasoning parts are skipped.
function messageText(message: any): string {
  if (!isAssistantMessage(message)) return "";

  const parts = message?.content ?? message?.parts ?? [];
  if (!Array.isArray(parts)) return "";

  let lastTool = -1;
  for (let i = 0; i < parts.length; i++) {
    const type = String(parts[i]?.type ?? "").toLowerCase();
    if (type === "tool" || type.includes("tool")) lastTool = i;
  }

  const text = parts
    .slice(lastTool + 1)
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text as string)
    .join("\n");

  return stripReasoning(text);
}

function findLastAssistant(list: any[]): { id: string; text: string } | null {
  if (!Array.isArray(list)) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (!isAssistantMessage(list[i])) continue;
    const id = String(list[i]?.id ?? list[i]?.info?.id ?? `idx-${i}`);
    return { id, text: messageText(list[i]) };
  }
  return null;
}

async function fetchLastAssistant(context: any, sessionID: string): Promise<{ id: string; text: string } | null> {
  try {
    if (context.data.session.message?.sync) {
      await context.data.session.message.sync(sessionID);
    }
    const cached = context.data.session.message?.list?.(sessionID) ?? [];
    const found = findLastAssistant(cached);
    if (found) return found;
  } catch {}

  try {
    const res = await context.client.session.messages({ sessionID });
    const body = res?.data ?? res;
    const list = Array.isArray(body) ? body : body?.data ?? [];
    return findLastAssistant(list);
  } catch {
    return null;
  }
}

async function speakLastResponse(context: any) {
  const sessionID = currentSessionID(context);
  if (!sessionID) {
    log("speak_last.no_session", {}, "warn");
    context.ui.toast.show({ message: "No active session", variant: "error" });
    return;
  }

  const last = await fetchLastAssistant(context, sessionID);
  if (!last) {
    log("speak_last.nothing", { sessionID }, "info");
    context.ui.toast.show({ message: "No response to speak", variant: "info" });
    return;
  }

  context.ui.toast.show({
    title: "Voice",
    message: "Synthesizing speech…",
    variant: "info",
    duration: 2000,
  });

  const tempFile = join(tmpdir(), `opencode-tts-${Date.now()}.mp3`);
  const body = JSON.stringify({
    model: "kokoro",
    input: last.text.slice(0, 5000),
    voice: process.env.KNET_VOICE || "af_heart",
    response_format: "mp3",
  });
  const ttsStarted = Date.now();
  log("speak_last.tts_start", { sessionID, chars: last.text.length });
  await curl([
    "-sS",
    "-f",
    "-X",
    "POST",
    `${TTS_URL}/v1/audio/speech`,
    "-H",
    "Content-Type: application/json",
    "--data-binary",
    body,
    "-o",
    tempFile,
  ]);
  log("speak_last.tts_done", { sessionID, ms: Date.now() - ttsStarted });

  context.ui.toast.show({
    title: "Voice",
    message: "Speaking…",
    variant: "success",
    duration: 2000,
  });

  log("speak_last.play_start", { sessionID, file: tempFile });
  const player = spawn("afplay", [tempFile], { stdio: "ignore" });
  player.once("close", (code) => {
    log("speak_last.play_end", { sessionID, code });
    try {
      unlinkSync(tempFile);
    } catch {}
  });
  player.once("error", (err) => {
    log("speak_last.play_error", { sessionID, error: err.message }, "error");
    try {
      unlinkSync(tempFile);
    } catch {}
    context.ui.toast.show({ message: `Playback failed: ${err.message}`, variant: "error" });
  });
}