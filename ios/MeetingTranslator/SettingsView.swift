import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var m: AppModel
    @Environment(\.presentationMode) private var presentationMode
    @State private var keyInput = ""
    @State private var keyMsg = ""
    @State private var testing = false

    var body: some View {
        NavigationView {
            Form {
                Section(header: Text("Claude API 金鑰"),
                        footer: Text("金鑰只存在這支 iPhone 的鑰匙圈，不會寫進 App 的程式，也不會上傳到 GitHub。費用記在你自己的 Anthropic 帳戶。")) {
                    Text(m.hasKey ? "✓ 這支 iPhone 已經存了金鑰" : "還沒有金鑰")
                        .foregroundColor(m.hasKey ? .green : .orange)
                    SecureField(m.hasKey ? "貼上新的金鑰可以更換" : "貼上 sk-ant- 開頭的金鑰", text: $keyInput)
                        .textContentType(.password)
                        .autocapitalization(.none)
                        .disableAutocorrection(true)
                    Button("儲存金鑰") {
                        let k = keyInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !k.isEmpty else { keyMsg = "請先貼上金鑰"; return }
                        keyMsg = Keychain.set(k) ? "已存好" : "存不進鑰匙圈，請再試一次"
                        keyInput = ""
                        m.hasKey = Keychain.get() != nil
                        m.updateStatus()
                    }
                    Button(testing ? "測試中…" : "測試金鑰") {
                        let typed = keyInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard let k = typed.isEmpty ? Keychain.get() : typed else { keyMsg = "請先貼上金鑰"; return }
                        testing = true
                        keyMsg = ""
                        m.testKey(k) { msg in keyMsg = msg; testing = false }
                    }
                    .disabled(testing)
                    if m.hasKey {
                        Button("刪除這支 iPhone 上的金鑰") {
                            Keychain.delete()
                            m.hasKey = false
                            m.updateStatus()
                            keyMsg = "已刪除"
                        }
                        .foregroundColor(.red)
                    }
                    if !keyMsg.isEmpty { Text(keyMsg).font(.footnote) }
                }

                Section(header: Text("還沒有金鑰")) {
                    Text("用手機或電腦打開 Claude Console，註冊並儲值後，到「API Keys」建立一把金鑰，複製後貼到上面。")
                        .font(.footnote)
                    Link("打開 Claude Console", destination: URL(string: "https://platform.claude.com/")!)
                    Link("打開 API Keys 頁面", destination: URL(string: "https://platform.claude.com/keys/api-keys")!)
                }

                Section(header: Text("翻譯模型")) {
                    Picker("模型", selection: $m.model) {
                        ForEach(ClaudeModel.allCases) { c in Text(c.short).tag(c) }
                    }
                    .pickerStyle(SegmentedPickerStyle())
                    Text("Haiku 快又便宜（建議），Sonnet 比較準、比較貴。Haiku 一場一小時的會議大約幾塊台幣，Sonnet 大約幾十塊，實際以 Claude Console 的帳單為準。")
                        .font(.footnote).foregroundColor(.secondary)
                }

                Section(header: Text("說明")) {
                    Text("語音辨識用 iPhone 內建的功能。支援的 iPhone 會直接在手機上辨識，不用等網路；翻譯要網路。停頓約 1 秒或一句講完，就會送去翻譯。")
                        .font(.footnote)
                }
            }
            .navigationBarTitle("設定", displayMode: .inline)
            .navigationBarItems(trailing: Button("完成") { presentationMode.wrappedValue.dismiss() })
        }
        .navigationViewStyle(StackNavigationViewStyle())
    }
}
