# 開會即時翻譯

開會時，對方說日文或英文，畫面即時出現原文和中文翻譯。

- 語言：日文、英文、中文（只聽打）、多語混講；每種語言各自記住翻譯方式
- 聽打：一律用 Soniox 串流辨識（用自己的 Soniox 金鑰），電腦和 iPhone 一樣
- 翻譯：日文、英文、混講用 Claude 雲端翻譯（用自己的 Claude 金鑰，每句定稿後才送那一句）。中文只聽打不翻譯（v118 拿掉 Soniox 串流翻譯）
- v117 起拿掉 Chrome 內建語音辨識、Chrome 內建翻譯、補標點小模型、sherpa-onnx
- 會後摘要：用自己的 Claude 金鑰整理會議紀要
- 金鑰只存在該裝置的瀏覽器，不會寫進網頁或 GitHub
- 會後會議紀錄頁：`minutes/`（Soniox 錄音檔辨識分講者，Claude 整理紀錄）
- `vendor/anthropic-sdk.js` 是官方 @anthropic-ai/sdk 1.21.0 打包成單一檔（授權見 vendor/anthropic-sdk-LICENSE.txt）
- `vendor/opencc.js` 是 opencc-js 1.4.2（簡體轉台灣繁體，授權見 vendor/opencc-LICENSE.txt）
