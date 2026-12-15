# 開會翻譯（iPhone App）

和網頁版一樣：對方說日文或英文，畫面上面是原文，下面是台灣繁體中文翻譯。
語音辨識用 iPhone 內建的 Speech 功能（支援的機型在手機上辨識），翻譯用 Claude API。
金鑰由使用者自己貼上，存在 iPhone 的鑰匙圈，程式和這個 repo 裡都沒有金鑰。

## 第一次安裝（免費 Apple ID，用傳輸線）

1. 在 Mac 上下載這個 repo（GitHub 網頁「Code」→「Download ZIP」，解壓縮）。
2. 打開 `ios/MeetingTranslator.xcodeproj`（需要 Xcode 16 以上，iOS 18 的手機要用 Xcode 16 才能安裝）。
3. Xcode 左邊點最上面的「MeetingTranslator」專案 →「Signing & Capabilities」：
   勾「Automatically manage signing」，Team 選你的 Apple ID（沒有的話按「Add an Account」登入）。
4. 「Bundle Identifier」改成你自己的、不會和別人重複的名字，例如 `com.你的名字.meetingtranslator`。
5. iPhone 用傳輸線接上 Mac，iPhone 上按「信任這部電腦」。
6. iPhone：「設定」→「隱私權與安全性」→ 最下面「開發者模式」打開，手機會重開機。
7. Xcode 上方選你的 iPhone，按 ▶︎（Run）。
8. 第一次會打不開：iPhone「設定」→「一般」→「VPN 與裝置管理」→ 點你的 Apple ID →「信任」。
9. 打開 App，按「⚙︎」貼上 Claude API 金鑰，按「🎤 開始」，允許麥克風和語音辨識。

## 之後

- 免費 Apple ID 安裝的 App 7 天後會打不開，再用 Xcode 按一次 ▶︎ 就好（資料和金鑰會留著）。
- 第一次用線配對後，Xcode「Window」→「Devices and Simulators」選這支 iPhone，勾「Connect via network」，
  以後 iPhone 和 Mac 在同一個 Wi-Fi 就能不接線安裝。
