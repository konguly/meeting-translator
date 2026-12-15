import Foundation
import Speech
import AVFoundation

/// iPhone 內建語音辨識（SFSpeechRecognizer）＋ 麥克風（AVAudioEngine）。
/// 麥克風一直開著；辨識「任務」在停頓後或 50 秒時換新的，換的時候麥克風不中斷，所以不會漏字。
/// 所有回呼都在主執行緒。
final class SpeechEngine {
    var onPartial: ((String) -> Void)?      // 還在講、還沒送出的字
    var onCommit: ((String) -> Void)?       // 一段講完，送去翻譯
    var onTrouble: ((String) -> Void)?      // 連續出錯，需要停下來

    private(set) var isRunning = false
    private(set) var onDevice = false

    private let audioEngine = AVAudioEngine()
    private var recognizer: SFSpeechRecognizer?
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?   // 麥克風執行緒會讀，所以用 lock
    private var task: SFSpeechRecognitionTask?
    private var taskStart = Date()
    private var committed = 0          // 這個任務的文字裡，已經送出去的字數
    private var lastText = ""
    private var pauseTimer: Timer?
    private var ageTimer: Timer?
    private var errorTimes: [Date] = []

    private let pauseSeconds: TimeInterval = 1.2
    private let maxTaskSeconds: TimeInterval = 50

    var engineRunning: Bool { audioEngine.isRunning }

    static func requestPermissions(_ done: @escaping (String?) -> Void) {
        SFSpeechRecognizer.requestAuthorization { auth in
            DispatchQueue.main.async {
                guard auth == .authorized else {
                    done("語音辨識沒有被允許。請到 iPhone「設定」>「隱私權與安全性」>「語音辨識」打開「開會翻譯」。")
                    return
                }
                AVAudioSession.sharedInstance().requestRecordPermission { ok in
                    DispatchQueue.main.async {
                        done(ok ? nil : "麥克風沒有被允許。請到 iPhone「設定」>「隱私權與安全性」>「麥克風」打開「開會翻譯」。")
                    }
                }
            }
        }
    }

    /// 開始聽。有問題時回傳要給使用者看的訊息。
    func start(locale: Locale) -> String? {
        if isRunning { stop() }
        guard let r = SFSpeechRecognizer(locale: locale) else { return "這支 iPhone 不支援這個語言的語音辨識" }
        guard r.isAvailable else { return "語音辨識暫時不能用，請確認網路後再按開始" }
        recognizer = r
        onDevice = r.supportsOnDeviceRecognition

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            return "打不開麥克風（\(error.localizedDescription)）"
        }
        let input = audioEngine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            return "拿不到麥克風，請確認沒有其他 App 正在用麥克風（例如通話或錄音）"
        }
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.lock.lock()
            let req = self.request
            self.lock.unlock()
            req?.append(buffer)
        }
        audioEngine.prepare()
        do {
            try audioEngine.start()
        } catch {
            input.removeTap(onBus: 0)
            return "麥克風啟動失敗（\(error.localizedDescription)）"
        }
        isRunning = true
        errorTimes = []
        startTask()
        ageTimer?.invalidate()
        ageTimer = Self.addTimer(5, repeats: true) { [weak self] in self?.checkAge() }
        return nil
    }

    func stop() {
        guard isRunning else { return }
        commitAll()
        onPartial?("")
        isRunning = false
        pauseTimer?.invalidate(); pauseTimer = nil
        ageTimer?.invalidate(); ageTimer = nil
        audioEngine.stop()
        audioEngine.inputNode.removeTap(onBus: 0)
        lock.lock()
        let req = request
        request = nil
        lock.unlock()
        req?.endAudio()
        task?.cancel()
        task = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - 辨識任務

    private func currentRequest() -> SFSpeechAudioBufferRecognitionRequest? {
        lock.lock(); defer { lock.unlock() }
        return request
    }

    private func startTask() {
        guard isRunning, let r = recognizer else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.taskHint = .dictation
        if r.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        if #available(iOS 16, *) { req.addsPunctuation = true }

        let oldTask = task
        lock.lock()
        let oldReq = request
        request = req
        lock.unlock()
        committed = 0
        lastText = ""
        taskStart = Date()
        pauseTimer?.invalidate(); pauseTimer = nil

        task = r.recognitionTask(with: req) { [weak self] result, error in
            DispatchQueue.main.async { self?.handle(req: req, result: result, error: error) }
        }
        oldReq?.endAudio()
        oldTask?.cancel()
    }

    private func handle(req: SFSpeechAudioBufferRecognitionRequest, result: SFSpeechRecognitionResult?, error: Error?) {
        guard isRunning, req === currentRequest() else { return }   // 舊任務的結果不用了
        if let result = result {
            update(result.bestTranscription.formattedString)
            if result.isFinal {
                commitAll()
                onPartial?("")
                startTask()
                return
            }
        }
        if error != nil {
            // 很久沒講話時，任務也會帶著錯誤結束；送出手上的字，再開一個新的
            commitAll()
            onPartial?("")
            let now = Date()
            errorTimes = errorTimes.filter { now.timeIntervalSince($0) < 20 } + [now]
            if errorTimes.count > 12 {
                onTrouble?("語音辨識一直中斷。請確認網路、麥克風，再按開始。")
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                guard let self = self, self.isRunning, req === self.currentRequest() else { return }
                self.startTask()
            }
        }
    }

    private func update(_ text: String) {
        if text != lastText {
            lastText = text
            pauseTimer?.invalidate()
            pauseTimer = Self.addTimer(pauseSeconds, repeats: false) { [weak self] in self?.paused() }
        }
        if committed > text.count { committed = text.count }
        var pending = String(text.dropFirst(committed))

        // 句尾後面已經開始講下一句：前一句先送
        if let cut = Self.lastSentenceEnd(in: pending) {
            send(String(pending.prefix(cut)))
            committed += cut
            pending = String(pending.dropFirst(cut))
        }
        // 很長都沒有句號：在逗號或空格切
        if pending.count > 100 {
            let cut = Self.softCut(in: pending)
            send(String(pending.prefix(cut)))
            committed += cut
            pending = String(pending.dropFirst(cut))
        }
        onPartial?(pending.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// 停了 1.2 秒沒有新字：這段送出，換一個新任務聽下一段
    private func paused() {
        guard isRunning else { return }
        if lastText.count > committed {
            commitAll()
            onPartial?("")
            startTask()
        }
    }

    private func checkAge() {
        guard isRunning else { return }
        if Date().timeIntervalSince(taskStart) > maxTaskSeconds {   // 一個任務最多約一分鐘，提早換
            commitAll()
            onPartial?("")
            startTask()
        }
    }

    private func commitAll() {
        if lastText.count > committed {
            send(String(lastText.dropFirst(committed)))
        }
        committed = lastText.count
    }

    private func send(_ piece: String) {
        let t = piece.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { onCommit?(t) }
    }

    /// 捲動畫面時計時器也要照跑，所以加在 .common 模式
    private static func addTimer(_ seconds: TimeInterval, repeats: Bool, _ block: @escaping () -> Void) -> Timer {
        let t = Timer(timeInterval: seconds, repeats: repeats) { _ in block() }
        RunLoop.main.add(t, forMode: .common)
        return t
    }

    // MARK: - 斷句

    private static let enders: Set<Character> = ["。", "！", "？", "!", "?"]

    /// 最後一個「後面還有字」的句尾位置（字數），沒有就回傳 nil
    static func lastSentenceEnd(in s: String) -> Int? {
        let chars = Array(s)
        var found: Int? = nil
        for i in 0..<chars.count {
            let c = chars[i]
            let isEnd = enders.contains(c) || (c == "." && i + 1 < chars.count && chars[i + 1].isWhitespace)
            if isEnd {
                let rest = chars[(i + 1)...].filter { !$0.isWhitespace }
                if !rest.isEmpty { found = i + 1 }
            }
        }
        return found
    }

    static func softCut(in s: String) -> Int {
        let chars = Array(s)
        let limit = min(90, chars.count)
        var i = limit - 1
        while i > 20 {
            if "、，,".contains(chars[i]) || chars[i].isWhitespace { return i + 1 }
            i -= 1
        }
        return limit
    }
}
