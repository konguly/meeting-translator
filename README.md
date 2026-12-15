# 開會即時翻譯

開會時，對方說日文或英文，畫面即時出現原文和中文翻譯。

- 語音辨識：瀏覽器內建 Web Speech API（電腦版 Chrome 支援時可在本機辨識；iPhone 用 Apple 的辨識）
- 翻譯方式可切換：
  - Chrome 內建 Translator API：免費、在自己電腦上翻（電腦版 Chrome 138 以上）
  - Claude：用自己的 Anthropic API 金鑰，手機也能用。金鑰只存在該裝置的瀏覽器
- `vendor/anthropic-sdk.js` 是官方 @anthropic-ai/sdk 1.21.0 打包成單一檔（授權見 vendor/anthropic-sdk-LICENSE.txt）
- `vendor/opencc.js` 是 opencc-js 1.4.2（簡體轉台灣繁體，授權見 vendor/opencc-LICENSE.txt）
