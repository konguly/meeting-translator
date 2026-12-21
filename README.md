# 開會即時翻譯

開會時，對方說日文或英文，畫面即時出現原文和中文翻譯。

- 語言：日文、英文、中文（只聽打）、多語混講；每種語言各自記住聽打和翻譯方式
- 聽打：電腦版 Chrome 內建語音辨識（日文、英文），或 Soniox 串流辨識（中文、混講、iPhone 一律用這個，用自己的 Soniox 金鑰）
- 翻譯：Chrome 內建 Translator API（免費、在自己電腦上翻），或 Soniox 串流翻譯（要配 Soniox 串流辨識）
- 補標點小模型：Chrome 內建聽打沒有標點時，在電腦上用小模型補（transformers.js 放在 `vendor/transformers`，3.8.1，Apache-2.0）
- 會後摘要：用自己的 Claude 金鑰整理會議紀要
- 金鑰只存在該裝置的瀏覽器，不會寫進網頁或 GitHub
- 會後會議紀錄頁：`minutes/`（Soniox 錄音檔辨識分講者，Claude 整理紀錄）
- `vendor/anthropic-sdk.js` 是官方 @anthropic-ai/sdk 1.21.0 打包成單一檔（授權見 vendor/anthropic-sdk-LICENSE.txt）
- `vendor/opencc.js` 是 opencc-js 1.4.2（簡體轉台灣繁體，授權見 vendor/opencc-LICENSE.txt）
