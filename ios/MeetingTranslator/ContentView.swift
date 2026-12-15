import SwiftUI
import UIKit

private let brand = Color(red: 0.184, green: 0.435, blue: 0.369)
private let micOrange = Color(red: 0.941, green: 0.659, blue: 0.298)

struct PaneLine: Identifiable {
    let id: Int
    let text: String
    let meta: String?
    let dim: Bool
    let live: Bool
}

struct ContentView: View {
    @EnvironmentObject var m: AppModel
    @State private var showSettings = false
    @State private var confirmClear = false
    @State private var toast: String? = nil

    private static let timeFmt: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "HH:mm:ss"; return f
    }()

    var body: some View {
        VStack(spacing: 0) {
            header
            VStack(spacing: 0) {
                if m.showSrc {
                    LinesPane(lines: srcLines, fontSize: CGFloat(m.fontSize * 0.8), weight: .regular,
                              empty: "對方說的原文會出現在這裡，新的字從最下面出現。")
                    HStack(spacing: 8) {
                        Rectangle().fill(brand.opacity(0.6)).frame(height: 2)
                        Text("↑ 原文　中文 ↓").font(.caption2).foregroundColor(.secondary).fixedSize()
                        Rectangle().fill(brand.opacity(0.6)).frame(height: 2)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 4)
                }
                LinesPane(lines: zhLines, fontSize: CGFloat(m.fontSize), weight: .medium,
                          empty: "翻好的中文會出現在這裡。")
            }
            bottomBar
        }
        .overlay(toastView, alignment: .bottom)
        .sheet(isPresented: $showSettings, onDismiss: { m.retryMissing() }) {
            SettingsView().environmentObject(m)
        }
        .alert(isPresented: $confirmClear) {
            Alert(title: Text("清除全部？"), message: Text("原文和翻譯都會清掉，不能復原。"),
                  primaryButton: .destructive(Text("清除")) { m.clear() },
                  secondaryButton: .cancel(Text("取消")))
        }
    }

    // MARK: - 上方：語言、開始鈕、狀態

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Picker("對方說的語言", selection: $m.lang) {
                    ForEach(SourceLang.allCases) { l in Text(l.label).tag(l) }
                }
                .pickerStyle(SegmentedPickerStyle())
                .frame(width: 130)
                Button(action: { m.toggle() }) {
                    Text(m.running ? "⏹ 停止" : "🎤 開始")
                        .font(.system(size: 19, weight: .bold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .background(m.running ? Color.red : micOrange)
                        .foregroundColor(m.running ? .white : Color(red: 0.23, green: 0.15, blue: 0))
                        .cornerRadius(12)
                }
            }
            Text(m.status)
                .font(.footnote)
                .foregroundColor(Color.white.opacity(0.9))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(brand.edgesIgnoringSafeArea(.top))
    }

    // MARK: - 下方工具列

    private var bottomBar: some View {
        HStack(spacing: 8) {
            Button("A−") { m.fontSize = max(14, m.fontSize - 3) }
            Button("A＋") { m.fontSize = min(60, m.fontSize + 3) }
            Button(m.showSrc ? "藏原文" : "顯示原文") { m.showSrc.toggle() }
            Spacer()
            Button("複製") {
                UIPasteboard.general.string = m.allText()
                flash("已複製全部文字")
            }
            Button("清除") { confirmClear = true }.foregroundColor(.red)
            Button(action: { showSettings = true }) { Image(systemName: "gearshape") }
                .accessibility(label: Text("設定"))
        }
        .font(.system(size: 16))
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(UIColor.secondarySystemBackground).edgesIgnoringSafeArea(.bottom))
    }

    @ViewBuilder private var toastView: some View {
        if let t = toast {
            Text(t)
                .font(.callout)
                .padding(.horizontal, 16).padding(.vertical, 10)
                .background(Color.black.opacity(0.8))
                .foregroundColor(.white)
                .cornerRadius(20)
                .padding(.bottom, 70)
        }
    }

    private func flash(_ t: String) {
        toast = t
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { if toast == t { toast = nil } }
    }

    // MARK: - 兩個窗格的內容

    private var srcLines: [PaneLine] {
        var out = m.segs.map { PaneLine(id: $0.id, text: $0.src, meta: Self.timeFmt.string(from: $0.time), dim: false, live: false) }
        if !m.live.isEmpty { out.append(PaneLine(id: -10, text: m.live, meta: nil, dim: true, live: true)) }
        return out
    }

    private var zhLines: [PaneLine] {
        m.segs.map { s -> PaneLine in
            if let e = s.err { return PaneLine(id: s.id, text: e, meta: nil, dim: true, live: false) }
            if s.zh.isEmpty { return PaneLine(id: s.id, text: "…", meta: nil, dim: true, live: false) }
            return PaneLine(id: s.id, text: s.zh, meta: nil, dim: false, live: false)
        }
    }
}

/// 一個會自己捲到最下面的窗格；字少的時候也從下面開始排
struct LinesPane: View {
    let lines: [PaneLine]
    let fontSize: CGFloat
    let weight: Font.Weight
    let empty: String

    private let bottomID = -1

    var body: some View {
        GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        if lines.isEmpty {
                            Text(empty).font(.callout).foregroundColor(.secondary)
                                .frame(maxWidth: .infinity)
                                .multilineTextAlignment(.center)
                        }
                        ForEach(lines) { l in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                if let meta = l.meta {
                                    Text(meta).font(.caption2).foregroundColor(.secondary)
                                }
                                Text(l.text)
                                    .font(.system(size: fontSize, weight: weight))
                                    .foregroundColor(l.dim ? .secondary : .primary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(.leading, 6)
                            .overlay(Rectangle().fill(l.live ? micOrange : Color.clear).frame(width: 3), alignment: .leading)
                            .id(l.id)
                        }
                        Color.clear.frame(height: 1).id(bottomID)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, minHeight: geo.size.height, alignment: .bottom)
                }
                .onAppear { proxy.scrollTo(bottomID, anchor: .bottom) }
                .onChange(of: lines.count) { _ in proxy.scrollTo(bottomID, anchor: .bottom) }
                .onChange(of: lines.last?.text ?? "") { _ in proxy.scrollTo(bottomID, anchor: .bottom) }
                .onChange(of: fontSize) { _ in proxy.scrollTo(bottomID, anchor: .bottom) }
            }
        }
    }
}
