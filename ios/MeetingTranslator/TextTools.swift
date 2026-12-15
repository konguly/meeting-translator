import Foundation

/// 和網頁版一樣的文字處理：去掉 Claude 的英文自言自語、簡體轉台灣繁體、檢查是不是中文。
enum TextTools {

    // MARK: 去掉英文的自言自語（wait、must be…）

    private static let meta: NSRegularExpression? = try? NSRegularExpression(
        pattern: "(\\bwait\\b|\\bhmm+\\b|\\bactually\\b|\\bmust be\\b|\\blet me\\b|\\bi should\\b|\\bi need to\\b|\\bfinal answer\\b|\\btranslation\\s*[:：]|\\bnote\\s*[:：])[^。！？.!?:：\\n]*[。！？.!?:：\\n]?\\s*",
        options: [.caseInsensitive])

    static func fixZh(_ input: String) -> String {
        var t = input
        if let re = meta {
            let ns = t as NSString
            let matches = re.matches(in: t, range: NSRange(location: 0, length: ns.length))
            if let last = matches.last {
                let end = last.range.location + last.range.length
                let rest = ns.substring(from: end)
                if !rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    t = rest
                } else {
                    t = re.stringByReplacingMatches(in: t, range: NSRange(location: 0, length: ns.length), withTemplate: "")
                }
            }
        }
        return toTW(t.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    // MARK: 簡體轉台灣繁體

    private static let toHant = StringTransform("Hans-Hant")
    private static let toHans = StringTransform("Hant-Hans")
    private static let delimiters: Set<Character> = ["。", "！", "？", "；", "，", "、", "：", "!", "?", ";", ",", "\n"]

    /// 只轉在簡體句子裡出現的詞，本來就是繁體的不動
    private static let twWords: [(String, String)] = [
        ("軟件", "軟體"), ("硬件", "硬體"), ("信息", "資訊"), ("視頻", "影片"), ("質量", "品質"),
        ("項目", "專案"), ("程序", "程式"), ("網絡", "網路"), ("服務器", "伺服器"), ("數據庫", "資料庫"),
        ("數據", "資料"), ("用戶", "使用者"), ("界面", "介面"), ("營銷", "行銷"), ("默認", "預設"),
        ("文件夾", "資料夾"), ("鼠標", "滑鼠"), ("打印", "列印"), ("屏幕", "螢幕"), ("短信", "簡訊"),
        ("激活", "啟用"), ("優化", "最佳化"), ("內存", "記憶體"), ("芯片", "晶片"), ("交互", "互動")
    ]

    static func toTW(_ text: String) -> String {
        if text.isEmpty { return text }
        var out = ""
        var clause = ""
        for ch in text {
            if delimiters.contains(ch) {
                out += convertClause(clause)
                out.append(ch)
                clause = ""
            } else {
                clause.append(ch)
            }
        }
        out += convertClause(clause)
        return out
    }

    private static func convertClause(_ part: String) -> String {
        if part.isEmpty { return part }
        let hant = part.applyingTransform(toHant, reverse: false) ?? part
        if hant == part { return part }                      // 沒有簡體字
        let hans = part.applyingTransform(toHans, reverse: false) ?? part
        var result: String
        if hans == part {
            result = hant                                    // 整句都是簡體
        } else {
            // 簡繁混在一起：只改簡體的字
            result = ""
            for ch in part {
                let s = String(ch)
                let h = s.applyingTransform(toHant, reverse: false) ?? s
                let back = s.applyingTransform(toHans, reverse: false) ?? s
                result += (h != s && back == s) ? h : s
            }
        }
        for (cn, tw) in twWords { result = result.replacingOccurrences(of: cn, with: tw) }
        return result
    }

    // MARK: 輸出是不是中文

    private static func isKana(_ u: Unicode.Scalar) -> Bool { (0x3040...0x30FF).contains(u.value) }
    private static func isCJK(_ u: Unicode.Scalar) -> Bool { isKana(u) || (0x3400...0x9FFF).contains(u.value) }
    private static func isLatin(_ u: Unicode.Scalar) -> Bool { (0x41...0x5A).contains(u.value) || (0x61...0x7A).contains(u.value) }

    /// 回傳 true 表示 Claude 沒翻成中文（回日文、幾乎全英文，或照抄原文）
    static func notZh(_ out: String, src: String) -> Bool {
        let us = Array(out.unicodeScalars)
        let kana = us.filter(isKana).count
        let cjk = us.filter(isCJK).count
        if cjk >= 4 && Double(kana) / Double(cjk) > 0.12 { return true }
        let latin = us.filter(isLatin).count
        if latin > 20 && cjk * 4 < latin { return true }
        let a = Array(out.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) })
        let bStr = String(String.UnicodeScalarView(src.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) }))
        if a.count >= 8 && bStr.unicodeScalars.count >= 8 {
            var k = 0
            while k + 8 <= a.count {
                let w = a[k..<(k + 8)]
                if w.filter(isCJK).count >= 6 {
                    let ws = String(String.UnicodeScalarView(w))
                    if bStr.contains(ws) { return true }
                }
                k += 2
            }
        }
        return false
    }
}
