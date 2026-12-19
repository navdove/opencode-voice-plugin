// OpenCode voice plugin audio helper (macOS).
//
// Streams 16 kHz mono int16 PCM of the microphone, with Apple voice
// processing (acoustic echo cancellation) enabled, to stdout. Audio played
// through this process is routed through the same voice-processing output so
// the assistant's own speech is cancelled from the mic stream.
//
// Commands on stdin (one per line):
//   play <path>   play a 24 kHz mono 16-bit WAV file
//   pause         pause playback (can be resumed)
//   resume        resume paused playback from the exact sample
//   stop          stop playback and discard the rest
//   quit          exit
//
// Status lines are written to stderr: RUNNING, PLAY_START, PLAY_DONE,
// PAUSED, RESUMED, STOPPED, PLAY_ERROR, ERROR.

import AVFoundation
import Foundation

signal(SIGPIPE, SIG_IGN)

let engine = AVAudioEngine()
let input = engine.inputNode
do {
    try input.setVoiceProcessingEnabled(true)
} catch {
    fputs("ERROR vp \(error)\n", stderr)
    exit(2)
}

let hw = engine.outputNode.inputFormat(forBus: 0)
engine.connect(engine.mainMixerNode, to: engine.outputNode, format: hw)

let playerFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: 24000,
    channels: 1,
    interleaved: false
)!
let player = AVAudioPlayerNode()
engine.attach(player)
engine.connect(player, to: engine.mainMixerNode, format: playerFormat)

let inFmt = input.outputFormat(forBus: 0)
let outFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
let monoInFmt = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: inFmt.sampleRate,
    channels: 1,
    interleaved: false
)!
let converter = AVAudioConverter(from: monoInFmt, to: outFmt)!
let stdoutHandle = FileHandle.standardOutput
var currentFile: AVAudioFile?
var playing = false
var paused = false
var playGeneration = 0

input.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { buffer, _ in
    let frames = Int(buffer.frameLength)
    guard frames > 0, let src = buffer.floatChannelData?[0] else { return }
    guard let mono = AVAudioPCMBuffer(pcmFormat: monoInFmt, frameCapacity: AVAudioFrameCount(frames)) else { return }
    mono.frameLength = AVAudioFrameCount(frames)
    memcpy(mono.floatChannelData![0], src, frames * MemoryLayout<Float>.size)
    let cap = AVAudioFrameCount(Double(frames) * 16000.0 / inFmt.sampleRate) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return }
    var err: NSError?
    var fed = false
    let block: AVAudioConverterInputBlock = { _, status in
        if fed { status.pointee = .noDataNow; return nil }
        fed = true
        status.pointee = .haveData
        return mono
    }
    converter.convert(to: out, error: &err, withInputFrom: block)
    if let p = out.int16ChannelData?[0], out.frameLength > 0 {
        stdoutHandle.write(Data(bytes: p, count: Int(out.frameLength) * MemoryLayout<Int16>.size))
    }
}

func startPlayback(_ path: String) {
    playGeneration += 1
    let gen = playGeneration
    player.stop()
    playing = false
    paused = false
    currentFile = nil
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else {
        fputs("PLAY_ERROR open\n", stderr)
        return
    }
    let f = file.processingFormat
    if f.channelCount != 1 || abs(f.sampleRate - 24000) > 1 {
        fputs("PLAY_ERROR format \(f.sampleRate)hz \(f.channelCount)ch\n", stderr)
        return
    }
    currentFile = file
    playing = true
    player.scheduleFile(file, at: nil, completionHandler: {
        DispatchQueue.main.async {
            if gen == playGeneration && playing && !paused {
                playing = false
                fputs("PLAY_DONE\n", stderr)
            }
        }
    })
    player.play()
    fputs("PLAY_START\n", stderr)
}

func pausePlayback() {
    if playing && !paused {
        player.pause()
        paused = true
        fputs("PAUSED\n", stderr)
    }
}

func resumePlayback() {
    if playing && paused {
        paused = false
        player.play()
        fputs("RESUMED\n", stderr)
    }
}

func stopPlayback() {
    if playing {
        playGeneration += 1
        playing = false
        paused = false
        player.stop()
        currentFile = nil
        fputs("STOPPED\n", stderr)
    }
}

engine.prepare()
do {
    try engine.start()
} catch {
    fputs("ERROR start \(error)\n", stderr)
    exit(2)
}
fputs("RUNNING\n", stderr)

let stdinHandle = FileHandle.standardInput
var lineBuffer = Data()
stdinHandle.readabilityHandler = { handle in
    let data = handle.availableData
    if data.isEmpty {
        DispatchQueue.main.async { exit(0) }
        return
    }
    lineBuffer.append(data)
    while let nl = lineBuffer.firstIndex(of: 0x0A) {
        let lineData = lineBuffer.subdata(in: lineBuffer.startIndex..<nl)
        lineBuffer.removeSubrange(lineBuffer.startIndex...nl)
        guard let line = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty else { continue }
        if line == "stop" {
            DispatchQueue.main.async { stopPlayback() }
        } else if line == "pause" {
            DispatchQueue.main.async { pausePlayback() }
        } else if line == "resume" {
            DispatchQueue.main.async { resumePlayback() }
        } else if line == "quit" {
            DispatchQueue.main.async { exit(0) }
        } else if line.hasPrefix("play ") {
            let path = String(line.dropFirst(5))
            DispatchQueue.main.async { startPlayback(path) }
        }
    }
}

RunLoop.main.run()
