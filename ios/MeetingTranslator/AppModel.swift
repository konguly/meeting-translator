import Foundation
import SwiftUI
import UIKit
import AVFoundation

enum SourceLang: String, CaseIterable, Identifiable {
    case ja, en
    var id: String { rawValue }
    var label: String { self == .ja ? "日文" : "英文" }
    var locale: Locale { Locale(identifier: self == .ja ? "ja-JP" : "en-US") }
}

struct Segment: Identifiable {
    let id: Int
    let lang: SourceLang
    let time: Date
    var src: String
    var zh: String = ""
    var done = false
    var err: String? = nil
}

/// 畫面的資料都在這裡；全部在主執行緒更新。
final class AppModel: ObservableObject {
    @Published var segs: [Segment] = []
    @Published var live = ""                       // 還在講的原文
    @Published var running = false
    @Published var status = ""
    @Published var hasKey = Keychain.get() != nil

    @Published var lang: SourceLang {
        didSet {
            UserDefaults.standard.set(lang.rawValue, forKey: "lang")
            if running && oldValue != lang { restartListening() }
            updateStatus()
        }
    }
    @Published var showSrc: Bool { didSet { UserDefaults.standard.set(showSrc, forKey: "showSrc") } }
    @Published var fontSize: Double { didSet { UserDefaults.standard.set(fontSize, forKey: "fontSize") } }
    @Published var model: ClaudeModel {
        didSet { UserDefaults.standard.set(model.rawValue, forKey: "model"); updateStatus() }
    }

    private let speech = SpeechEngine()
    private var nextID = 1
    private var queue: [Int] = []
    private var inflight = 0
    private let maxInflight = 3
    private var observers: [NSObjectProtocol] = []

    init() {
        let d = UserDefaults.standard
        _lang = Published(initialValue: SourceLang(rawValue: d.string(forKey: "lang") ?? "") ?? .ja)
        _showSrc = Published(initialValue: d.object(forKey: "showSrc") as? Bool ?? true)
        _fontSize = Published(initialValue: d.object(forKey: "fontSize") as? Double ?? 22)
        _model = Published(initialValue: ClaudeModel(rawValue: d.string(forKey: "model") ?? "") ?? .haiku)

        speech.onPartial = { [weak self] t in self?.live = t }
        speech.onCommit = { [weak self] t in self?.addFinal(t) }
        speech.onTrouble = { [weak self] msg in self?.stop(message: msg) }

        // 來電或其他 App 搶走麥克風
        observers.append(NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let self = self, self.running,
                  let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            self.stop(message: "被來電或其他 App 打斷了，請再按開始")
        })
        updateStatus()
    }

    deinit { observers.forEach { NotificationCenter.default.removeObserver($0) } }

    // MARK: - 開始、停止

    func toggle() {
        if running { stop() } else { start() }
    }

    func start() {
        SpeechEngine.requestPermissions { [weak self] err in
            guard let self = self else { return }
            if let err = err { self.status = err; return }
            if let err = self.speech.start(locale: self.lang.locale) { self.status = err; return }
            self.running = true
            UIApplication.shared.isIdleTimerDisabled = true      // 聽的時候螢幕不關
            self.updateStatus()
        }
    }

    func stop(message: String? = nil) {
        speech.stop()
        running = false
        live = ""
        UIApplication.shared.isIdleTimerDisabled = false
        if let m = message { status = m } else { updateStatus() }
    }

    private func restartListening() {
        speech.stop()
        if let err = speech.start(locale: lang.locale) { stop(message: err) }
    }

    /// 從背景回來時，麥克風可能被系統停掉了，自動接上
    func resumeIfNeeded() {
        if running && !speech.engineRunning { restartListening() }
        hasKey = Keychain.get() != nil
        updateStatus()
    }

    func updateStatus() {
        var parts: [String] = []
        if running {
            parts.append("正在聽\(lang.label)" + (speech.onDevice ? "（在手機上辨識）" : ""))
        } else {
            parts.append("對方說\(lang.label)，按開始")
        }
        parts.append("翻譯：Claude \(model.short)" + (hasKey ? "" : "（還沒填金鑰）"))
        status = parts.joined(separator: " ｜ ")
    }

    // MARK: - 翻譯

    private func addFinal(_ text: String) {
        let s = Segment(id: nextID, lang: lang, time: Date(), src: text)
        nextID += 1
        segs.append(s)
        if segs.count > 2000 { segs.removeFirst(segs.count - 2000) }
        queue.append(s.id)
        pump()
    }

    private func pump() {
        guard let key = Keychain.get() else {
            hasKey = false
            for id in queue { update(id) { $0.err = "（還沒填金鑰，到「設定」貼上後就會開始翻）" } }
            queue.removeAll()
            return
        }
        while inflight < maxInflight, !queue.isEmpty {
            let id = queue.removeFirst()
            guard let idx = segs.firstIndex(where: { $0.id == id }) else { continue }
            let seg = segs[idx]
            // 前面幾句當參考，讓 Claude 知道上下文
            var ctx: [(String, String)] = []
            var j = idx - 1
            while j >= 0 && ctx.count < 4 {
                let p = segs[j]
                if p.lang == seg.lang && !p.zh.isEmpty && p.err == nil { ctx.insert((p.src, p.zh), at: 0) }
                j -= 1
            }
            inflight += 1
            ClaudeClient.translate(text: seg.src, lang: seg.lang, context: ctx, model: model, key: key) { [weak self] result in
                guard let self = self else { return }
                self.inflight -= 1
                switch result {
                case .success(let zh): self.update(id) { $0.zh = zh; $0.done = true; $0.err = nil }
                case .failure(let e): self.update(id) { $0.err = e.message; $0.done = true }
                }
                self.pump()
            }
        }
    }

    private func update(_ id: Int, _ change: (inout Segment) -> Void) {
        guard let i = segs.firstIndex(where: { $0.id == id }) else { return }
        change(&segs[i])
    }

    /// 金鑰改了以後，把「還沒填金鑰」的句子重新翻
    func retryMissing() {
        hasKey = Keychain.get() != nil
        for s in segs where s.zh.isEmpty && (s.err?.contains("金鑰") ?? false) { update(s.id) { $0.err = nil; $0.done = false }; queue.append(s.id) }
        pump()
        updateStatus()
    }

    func clear() {
        segs.removeAll()
        queue.removeAll()
        live = ""
    }

    func allText() -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return segs.map { "[\(f.string(from: $0.time))] \($0.src)\n\($0.err ?? $0.zh)" }.joined(separator: "\n\n")
    }

    /// 「測試金鑰」：翻一句很短的話
    func testKey(_ key: String, done: @escaping (String) -> Void) {
        ClaudeClient.translate(text: "こんにちは。よろしくお願いします。", lang: .ja, context: [], model: model, key: key) { r in
            switch r {
            case .success(let zh): done("✓ 金鑰可以用：「\(zh)」")
            case .failure(let e): done("✗ \(e.message)")
            }
        }
    }
}
