import Foundation

enum ClaudeModel: String, CaseIterable, Identifiable {
    case haiku = "claude-haiku-5-5"
    case sonnet = "claude-sonnet-5-5"
    var id: String { rawValue }
    var label: String { self == .haiku ? "Haiku 5.5（快、便宜，建議）" : "Sonnet 5.5（比較準、比較貴）" }
    var short: String { self == .haiku ? "Haiku 5.5" : "Sonnet 5.5" }
}

struct TranslateError: Error {
    let message: String
    var notZh = false
}

/// 直接從 iPhone 呼叫 Claude API（Messages API），提示詞和網頁版 v13 一樣。
enum ClaudeClient {
    private static let endpoint = URL(string: "https://api.anthropic.com/v1/messages")!

    static func systemPrompt(_ lang: SourceLang) -> String {
        "你是台灣商務會議的即時口譯員。使用者會給你一段語音辨識出來的\(lang == .ja ? "日文" : "英文")（也可能混著英文或日文），請翻成台灣慣用的繁體中文。\n" +
        "規則：\n" +
        "1. 一律用繁體中文和台灣的慣用詞語，例如：軟體（不是软件）、資訊（不是信息）、影片（不是视频）、品質（不是质量）、專案（不是项目）、程式（不是程序）、網路、伺服器、資料庫、使用者、介面、品牌、行銷、預算、客戶。語氣自然，像台灣人在開會時說話。\n" +
        "2. 語音辨識可能有錯字、沒有標點，請依上下文推測原意，加上中文標點。\n" +
        "3. 只輸出譯文本身。不要解釋、不要註解、不要英文說明、不要列出其他譯法、不要寫出你的思考過程，也不要重複原文。\n" +
        "4. 不要翻「前面的內容」那一段，那只是參考。" +
        "\n無論原文是什麼語言，輸出一定是繁體中文。"
    }

    /// context：前面幾句的（原文, 中文），只給 Claude 參考
    static func translate(text: String, lang: SourceLang, context: [(String, String)], model: ClaudeModel, key: String,
                          strict: Bool = false, done: @escaping (Result<String, TranslateError>) -> Void) {
        var user = ""
        if !strict && !context.isEmpty {
            user += "前面的內容（只供參考，不要翻）：\n" + context.map { "\($0.0)\n→ \($0.1)" }.joined(separator: "\n") + "\n\n"
        }
        user += "請把 <原文> 裡的內容翻成台灣慣用的繁體中文，只輸出中文譯文：\n<原文>\n\(text)\n</原文>"
        if strict {
            user += "\n\n注意：上一次你輸出了日文或照抄原文，這是錯的。這次輸出必須全部是繁體中文，不可以出現任何日文假名，也不可以照抄原文。"
        }

        var body: [String: Any] = [
            "model": model.rawValue,
            "max_tokens": 2048,
            "output_config": ["effort": "low"],
            "system": systemPrompt(lang),
            "messages": [["role": "user", "content": user]]
        ]
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 40
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.setValue(key, forHTTPHeaderField: "x-api-key")
        req.setValue("2026-10-21", forHTTPHeaderField: "anthropic-version")
        if model == .sonnet {
            // Sonnet 被安全機制擋下時，伺服器自動改用別的模型重試
            req.setValue("server-side-fallback-2026-07-01", forHTTPHeaderField: "anthropic-beta")
            body["fallbacks"] = "default"
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        URLSession.shared.dataTask(with: req) { data, resp, err in
            let result: Result<String, TranslateError>
            if let err = err {
                result = .failure(TranslateError(message: "連不上 Claude，請檢查網路（\(err.localizedDescription)）"))
            } else {
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let json = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] ?? [:]
                if code != 200 {
                    let apiMsg = ((json["error"] as? [String: Any])?["message"] as? String) ?? ""
                    result = .failure(TranslateError(message: ClaudeClient.errorText(code: code, apiMessage: apiMsg)))
                } else if (json["stop_reason"] as? String) == "refusal" {
                    result = .failure(TranslateError(message: "（這段 Claude 拒絕翻譯）"))
                } else {
                    let blocks = json["content"] as? [[String: Any]] ?? []
                    let raw = blocks.filter { ($0["type"] as? String) == "text" }.compactMap { $0["text"] as? String }.joined()
                    let zh = TextTools.fixZh(raw)
                    if zh.isEmpty || TextTools.notZh(zh, src: text) {
                        result = .failure(TranslateError(message: "（這段沒翻成中文，請再說一次）", notZh: true))
                    } else {
                        result = .success(zh)
                    }
                }
            }
            DispatchQueue.main.async {
                if case .failure(let e) = result, e.notZh, !strict {
                    ClaudeClient.translate(text: text, lang: lang, context: context, model: model, key: key, strict: true, done: done)
                } else {
                    done(result)
                }
            }
        }.resume()
    }

    static func errorText(code: Int, apiMessage: String) -> String {
        let m = apiMessage.lowercased()
        switch code {
        case 401: return "金鑰不對或已被刪除，請到「設定」重新貼上金鑰"
        case 403: return "這把金鑰沒有權限使用這個模型"
        case 429: return "用得太快了，Claude 請我們稍等一下"
        case 529, 503: return "Claude 現在太忙，等一下再試"
        case 400 where m.contains("credit") || m.contains("balance"):
            return "Anthropic 帳戶的額度用完了，請到 Claude Console 儲值"
        default:
            return "Claude 回了錯誤（\(code)）" + (apiMessage.isEmpty ? "" : "：\(apiMessage)")
        }
    }
}
