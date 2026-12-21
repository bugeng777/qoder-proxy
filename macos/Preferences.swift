import SwiftUI
import AppKit

struct Profile: Codable, Equatable {
    var override = false
    var images = true
    var thinking: String?
    var reasoningEffort: String?
    var thinkingBudget: Int?
    var contextWindow: Int?
    var maxOutputTokens: Int?
}

struct Configuration: Codable, Equatable {
    var defaultModel = "auto"
    var concurrency = 2
    var timeout = 300
    var profiles: [String:Profile] = [:]
}

struct Available: Decodable, Identifiable {
    var id: String
    var vision: Bool
    var contextWindows: [Int]?
    var outputOptions: [Int]?
    var category: String?
    var summary: String?
    var reasoning: Bool?
    var thinkingControllable: Bool?
    var internalKey: String?
    var toolFormat: String?
    var latencyMs: Int?
    var probedAt: String?

    var maxContext: Int? { contextWindows?.max() }
    var maxOutput: Int? { outputOptions?.max() }
}

private func formatTokenShort(_ n: Int) -> String {
    if n == 1_000_000 { return "1M" }
    if n >= 16384 && n % 1024 == 0 { return "\(n / 1024)K" }
    if n % 1000 == 0 { return "\(n / 1000)K" }
    return n.formatted()
}

struct CapPill: View {
    let text: String
    var systemImage: String? = nil
    var tint: Color = .secondary

    var body: some View {
        HStack(spacing: 3) {
            if let systemImage {
                Image(systemName: systemImage).font(.system(size: 9.5))
            }
            Text(text).font(.system(size: 10.5, weight: .medium))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(tint.opacity(0.11), in: Capsule())
    }
}
struct Counts: Decodable, Identifiable {
    var id: String
    var success, failed: Int
}
struct Latest: Decodable {
    var model: String
    var ok: Bool
    var ms: Int
    var thinking, reasoningEffort: String?
    var thinkingBudget, contextWindow, maxOutputTokens: Int?
}
struct Metrics: Decodable {
    var started: Double
    var active, waiting, success, failed: Int
    var models: [Counts]
    var last: Latest?
}
struct HermesSetupResult: Decodable {
    var ok: Bool
    var message: String
}
struct ProbeProgress: Decodable {
    var mode: String?
    var completed: Int
    var total: Int
    var current: String?
}
struct ProbeStatus: Decodable {
    var check_interval_seconds: Int?
    var last_cli_version: String?
    var probed_cli_version: String?
    var probed_at: String?
    var last_checked_at: String?
    var next_check_at: String?
    var status: String?
    var probing: Bool?
    var progress: ProbeProgress?
    var last_error: String?
}
struct Snapshot: Decodable {
    var models: [Available]
    var config: Configuration
    var stats: Metrics
    var probe: ProbeStatus?
    var saved: Bool
    var error: String?
    var hermesResult: HermesSetupResult?
}

@MainActor
final class PanelStore: ObservableObject {
    @Published var snapshot: Snapshot?
    @Published var draft = Configuration() { didSet { if oldValue != draft { notice = "" } } }
    @Published var selected = "auto"
    @Published var tab = 0
    @Published var notice = ""
    @Published var saving = false
    var onHermesSetupResult: ((HermesSetupResult) -> Void)?
    private var window: NSWindow?
    private var timer: Timer?

    func start() {
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine() {
                guard let value = try? JSONDecoder().decode(Snapshot.self, from: Data(line.utf8)) else { continue }
                DispatchQueue.main.async { self.receive(value) }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    func receive(_ value: Snapshot) {
        let initial = snapshot == nil
        if initial || value.saved { draft = value.config }
        if initial || selected == "auto" && snapshot?.models.count == 1 && value.models.count > 1 {
            selected = value.models.first(where: { $0.id == "DeepSeek-V4-Pro" })?.id ?? draft.defaultModel
        }
        if value.saved || value.error != nil {
            saving = false
            notice = value.error ?? "已保存，新请求生效"
        }
        if let result = value.hermesResult {
            onHermesSetupResult?(result)
        }
        snapshot = value
    }

    func refresh() { print("{}"); fflush(stdout) }
    func setupHermes() { print("{\"setupHermes\":true}"); fflush(stdout) }
    func probeModels(force: Bool = false) {
        print("{\"probeModels\":true,\"force\":\(force ? "true" : "false")}")
        fflush(stdout)
    }
    func save() {
        guard let data = try? JSONEncoder().encode(["save":draft]) else { return }
        saving = true
        notice = ""
        print(String(decoding:data,as:UTF8.self))
        fflush(stdout)
    }

    func show(_ page: Int) {
        tab = page
        if window == nil {
            let controller = NSHostingController(rootView: PreferencesView(store:self))
            let panel = NSWindow(contentViewController:controller)
            panel.title = "Qoder Proxy"
            panel.styleMask = [.titled,.closable,.miniaturizable]
            panel.isReleasedWhenClosed = false
            panel.center()
            window = panel
            timer = Timer.scheduledTimer(withTimeInterval: 2, repeats:true) { [weak self] _ in
                Task { @MainActor in
                    if self?.window?.isVisible == true { self?.refresh() }
                }
            }
        }
        if window?.isVisible != true, let snapshot { draft = snapshot.config; notice = "" }
        refresh()
        NSApp.activate(ignoringOtherApps:true)
        window?.makeKeyAndOrderFront(nil)
    }
}

struct PresetSlider: View {
    let title: String
    let steps: [Int]
    @Binding var value: Int
    let seconds: Bool

    init(_ title: String, _ steps: [Int], _ value: Binding<Int>, seconds: Bool = false) {
        self.title = title
        self.steps = steps
        self._value = value
        self.seconds = seconds
    }

    init(_ title: String, _ steps: [Int], _ value: Binding<Int?>) {
        self.init(title, [0] + steps, Binding(
            get: { value.wrappedValue ?? 0 },
            set: { value.wrappedValue = $0 == 0 ? nil : $0 }
        ))
    }

    private func display(_ n: Int) -> String {
        if n == 0 { return "自动" }
        if seconds { return n % 60 == 0 ? "\(n / 60) 分钟" : "\(n) 秒" }
        if n == 1_000_000 { return "1M" }
        if n >= 16384 && n % 1024 == 0 { return "\(n / 1024)K" }
        if n % 1000 == 0 { return "\(n / 1000)K" }
        return n.formatted()
    }

    // Older settings may fall between stops. Keep the exact value until a new stop is selected.
    var position: Binding<Double> {
        Binding(get: {
            let nearest = steps.indices.min { abs(steps[$0] - value) < abs(steps[$1] - value) } ?? 0
            return Double(nearest)
        }, set: { index in
            value = steps[min(steps.count - 1, max(0, Int(index.rounded())))]
        })
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(title).frame(width: 96, alignment: .leading)
            Slider(value: position, in: 0...Double(steps.count - 1), step: 1) {
                Text(title)
            }.labelsHidden().accessibilityValue(display(value)).tint(.accentColor)
            Menu {
                ForEach(steps, id: \.self) { n in
                    Button { value = n } label: {
                        if n == value { Label(display(n), systemImage: "checkmark") }
                        else { Text(display(n)) }
                    }
                }
            } label: {
                Text(display(value)).monospacedDigit()
            }
            .frame(width: 98, alignment: .trailing)
            .accessibilityLabel(title + "预设")
            .help(value == 0 ? "自动" : seconds ? "\(value) 秒" : String(value))
        }
    }
}

enum ModelFilter: String, CaseIterable, Identifiable {
    case all = "全部"
    case vision = "可传图"
    case ctx1m = "1M 窗口"
    case out384k = "384K 输出"
    case thinkCtrl = "思考可控"
    case routes = "路由档位"
    var id: String { rawValue }
}

struct ModelList: View {
    @ObservedObject var store: PanelStore
    let info: Snapshot
    @State private var query = ""
    @State private var filter: ModelFilter = .all
    @State private var copied = ""

    private func copy(_ text: String) {
        let board = NSPasteboard.general
        board.clearContents()
        if board.setString(text, forType:.string) {
            copied = text
            DispatchQueue.main.asyncAfter(deadline:.now()+1.5) {
                if copied == text { copied = "" }
            }
        }
    }

    private func matches(_ m: Available) -> Bool {
        if !query.isEmpty {
            let hitId = m.id.localizedCaseInsensitiveContains(query)
            let hitSummary = m.summary?.localizedCaseInsensitiveContains(query) == true
            let hitKey = m.internalKey?.localizedCaseInsensitiveContains(query) == true
            if !hitId && !hitSummary && !hitKey { return false }
        }
        switch filter {
        case .all: return true
        case .vision: return m.vision
        case .ctx1m: return (m.maxContext ?? 0) >= 1_000_000
        case .out384k: return (m.maxOutput ?? 0) >= 393_216
        case .thinkCtrl: return m.thinkingControllable == true
        case .routes: return m.category == "route"
        }
    }

    var body: some View {
        let rows = info.models.filter(matches)
        let ids = rows.map(\.id).joined(separator:"\n")
        let probedAt = info.models.compactMap(\.probedAt).first
        VStack(spacing:0) {
            HStack(spacing:10) {
                Image(systemName:"magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索模型、用途或内部键", text:$query).textFieldStyle(.plain)
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName:"xmark.circle.fill") }.buttonStyle(.plain)
                }
                Text("\(rows.count) 项").foregroundStyle(.secondary)
                Button(copied == ids && !ids.isEmpty ? "已复制" : "复制列表") { copy(ids) }.disabled(rows.isEmpty)
            }.padding(.horizontal,20).frame(height:44)
            HStack(spacing:6) {
                ForEach(ModelFilter.allCases) { item in
                    let active = filter == item
                    Button(item.rawValue) { filter = item }
                        .buttonStyle(.plain)
                        .font(.system(size: 11, weight: active ? .semibold : .regular))
                        .foregroundStyle(active ? Color.white : Color.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3.5)
                        .background(active ? Color.accentColor : Color.secondary.opacity(0.12), in: Capsule())
                }
                Spacer()
            }.padding(.horizontal,20).padding(.bottom,10)
            Divider()
            ScrollView {
                VStack(spacing:0) {
                    ForEach(rows) { model in
                        let imgDisabled = info.config.profiles[model.id]?.images == false
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing:8) {
                                Text(model.id).font(.system(size:13, weight:.medium, design:.monospaced)).lineLimit(1)
                                if info.config.defaultModel == model.id {
                                    CapPill(text: "默认", tint: .accentColor)
                                }
                                if model.category == "route" {
                                    CapPill(text: "路由", tint: .indigo)
                                }
                                Spacer()
                                Button { copy(model.id) } label: {
                                    Image(systemName:copied == model.id ? "checkmark" : "doc.on.doc").frame(width:18)
                                }.help("复制模型 ID").accessibilityLabel("复制 " + model.id)
                                Button("设置") {
                                    store.selected = model.id
                                    store.tab = 0
                                }.help("编辑此模型的参数")
                            }.buttonStyle(.borderless)
                            HStack(spacing: 6) {
                                if let summary = model.summary {
                                    Text(summary)
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                if model.vision {
                                    CapPill(text: imgDisabled ? "图片已关" : "可传图", systemImage: "photo", tint: imgDisabled ? .orange : .green)
                                } else {
                                    CapPill(text: "仅文本", tint: .secondary)
                                }
                                if let maxCtx = model.maxContext {
                                    CapPill(text: formatTokenShort(maxCtx), tint: maxCtx >= 1_000_000 ? .blue : .secondary)
                                }
                                if let maxOut = model.maxOutput {
                                    CapPill(text: "出 " + formatTokenShort(maxOut), tint: maxOut >= 393_216 ? .teal : .secondary)
                                }
                                if model.thinkingControllable == true {
                                    CapPill(text: "思考可控", systemImage: "brain", tint: .purple)
                                } else if model.reasoning == true {
                                    CapPill(text: "思考", systemImage: "brain", tint: .secondary)
                                }
                            }
                        }
                        .padding(.vertical, 8)
                        .help(model.internalKey.map { "内部路由键：\($0)" } ?? model.id)
                        if model.id != rows.last?.id { Divider() }
                    }
                    if rows.isEmpty { Text("没有匹配的模型").foregroundStyle(.secondary).padding() }
                }.padding(.horizontal,20).padding(.vertical,4)
            }.background(Color(nsColor:.controlBackgroundColor))
            Divider()
            HStack(spacing: 10) {
                if info.probe?.probing == true, let prog = info.probe?.progress {
                    ProgressView().controlSize(.small)
                    Text("正在探测模型能力 \(prog.completed)/\(prog.total)" + (prog.current.map { "（\($0)）" } ?? ""))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    let cliVer = info.probe?.probed_cli_version ?? info.probe?.last_cli_version
                    let verPart = cliVer.map { "CLI \($0) · " } ?? ""
                    Text(probedAt.map { "\(verPart)每日检测版本变化自动重测 · 最近实测 \($0)" }
                         ?? "\(verPart)每日检测版本变化自动重测")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                Button(info.probe?.probing == true ? "探测中…" : "立即重测") {
                    store.probeModels(force: true)
                }
                .controlSize(.small)
                .disabled(info.probe?.probing == true)
                .help("立即重新探测全部模型的真实能力（看图 / 窗口 / 输出 / 思考）")
            }.padding(.horizontal, 20).padding(.vertical, 8)
        }
    }
}

struct PreferencesView: View {
    @ObservedObject var store: PanelStore
    private var profile: Binding<Profile> {
        Binding(get:{ store.draft.profiles[store.selected] ?? Profile() },
                set:{ store.draft.profiles[store.selected] = $0; store.notice = "" })
    }
    private func settings(_ info: Snapshot) -> some View {
        let p = profile
        let selectedModel = info.models.first { $0.id == store.selected }
        let vision = selectedModel?.vision == true
        let windows = selectedModel?.contextWindows ?? [16000, 32000, 64000, 128000, 200000, 256000, 512000, 1000000]
        let outputs = (selectedModel?.outputOptions ?? [16384, 32768]).filter {
            $0 <= (p.wrappedValue.contextWindow ?? Int.max)
        }
        let budgets = [512, 1024, 2048, 4096, 8192, 16384].filter { $0 < (p.wrappedValue.maxOutputTokens ?? 32768) }
        return Form {
            Section("代理通用设置") {
                Picker("未指定模型时使用",selection:$store.draft.defaultModel) {
                    ForEach(info.models) { Text($0.id).tag($0.id) }
                    if !info.models.contains(where: { $0.id == store.draft.defaultModel }) {
                        Text(store.draft.defaultModel + "（暂不可用）").tag(store.draft.defaultModel)
                    }
                }
                PresetSlider("最大并发数", Array(1...16), $store.draft.concurrency)
                PresetSlider("单次调用超时", [10, 30, 60, 120, 180, 300, 600, 900, 1800, 3600], $store.draft.timeout, seconds: true)
            }
            Section {
                Picker("编辑模型",selection:$store.selected) {
                    ForEach(info.models) { Text($0.id).tag($0.id) }
                }
                if let m = selectedModel, (m.summary != nil || m.maxContext != nil || m.maxOutput != nil) {
                    VStack(alignment: .leading, spacing: 6) {
                        if let summary = m.summary {
                            Text(summary).font(.caption).foregroundStyle(.secondary)
                        }
                        HStack(spacing: 6) {
                            CapPill(text: m.vision ? "可传图" : "仅文本", systemImage: m.vision ? "photo" : nil, tint: m.vision ? .green : .secondary)
                            if let wins = m.contextWindows, !wins.isEmpty {
                                CapPill(text: "窗口 " + wins.map(formatTokenShort).joined(separator: "/"), tint: .blue)
                            }
                            if let maxOut = m.maxOutput {
                                CapPill(text: "最大输出 " + formatTokenShort(maxOut), tint: .teal)
                            }
                            if m.thinkingControllable == true {
                                CapPill(text: "思考可控", systemImage: "brain", tint: .purple)
                            } else if m.reasoning == true {
                                CapPill(text: "支持思考", systemImage: "brain", tint: .secondary)
                            }
                            if let key = m.internalKey {
                                CapPill(text: key, tint: .secondary)
                            }
                        }
                    }.padding(.vertical, 2)
                }
                Picker("参数优先级",selection:p.override) {
                    Text("客户端优先").tag(false)
                    Text("代理优先").tag(true)
                }.pickerStyle(.segmented).frame(maxWidth:380)
                Picker("思考模式",selection:Binding(get:{p.wrappedValue.thinking},set:{ mode in
                    var updated = p.wrappedValue
                    updated.thinking = mode
                    if mode != "enabled" { updated.thinkingBudget = nil }
                    if mode == "disabled" { updated.reasoningEffort = nil }
                    p.wrappedValue = updated
                })) {
                    Text("跟随默认").tag(String?.none)
                    ForEach(["auto","enabled","adaptive","disabled"],id:\.self) { mode in
                        Text(["auto":"自动","enabled":"开启","adaptive":"自适应","disabled":"关闭"][mode]!).tag(Optional(mode))
                    }
                }
                Picker("思考强度",selection:p.reasoningEffort) {
                    Text("跟随默认").tag(String?.none)
                    ForEach(["low","medium","high","max"],id:\.self) { effort in
                        Text(["low":"低","medium":"中","high":"高","max":"最高"][effort]!).tag(Optional(effort))
                    }
                }.disabled(p.wrappedValue.thinking == "disabled")
                PresetSlider("思考预算", budgets.isEmpty ? [512] : budgets, p.thinkingBudget)
                    .disabled(p.wrappedValue.thinking != "enabled")
                PresetSlider("上下文窗口", windows, Binding(get: { p.wrappedValue.contextWindow }, set: { newWindow in
                    var updated = p.wrappedValue
                    updated.contextWindow = newWindow
                    if let window = newWindow, let limit = updated.maxOutputTokens, limit > window {
                        updated.maxOutputTokens = selectedModel?.outputOptions?.last(where: { $0 < window })
                    }
                    p.wrappedValue = updated
                }))
                PresetSlider("最大输出", outputs.isEmpty ? [16384] : outputs, p.maxOutputTokens)
                Toggle(vision ? "允许图片输入" : "图片输入尚未验证",isOn:Binding(get:{ vision && p.wrappedValue.images },set:{ p.wrappedValue.images = $0 })).disabled(!vision)
            } header: { Text("按模型配置") } footer: {
                Text("拖动滑块或点击右侧数值选择预设。Token 滑块最左侧为自动。开启思考后可设预算，实际上限取决于模型。")
            }
        }.formStyle(.grouped)
    }
    private func metrics(_ stats: Metrics) -> some View {
        Form {
            Section("本次启动以来") {
                LabeledContent("启动时间",value:Date(timeIntervalSince1970:stats.started/1000).formatted())
                LabeledContent("处理中",value:String(stats.active))
                LabeledContent("排队中",value:String(stats.waiting))
                LabeledContent("成功 / 失败",value:"\(stats.success) / \(stats.failed)")
            }
            if let last = stats.last {
                Section("最近完成的请求 · 代理传参") {
                    LabeledContent(last.model,value:"\(last.ok ? "成功" : "失败") · \(last.ms) ms")
                    LabeledContent("思考模式 / 强度",value:"\(last.thinking ?? "默认") / \(last.reasoningEffort ?? "默认")")
                    LabeledContent("思考预算",value:last.thinkingBudget.map(String.init) ?? "默认")
                    LabeledContent("上下文窗口",value:last.contextWindow.map(String.init) ?? "默认")
                    LabeledContent("最大输出",value:last.maxOutputTokens.map(String.init) ?? "默认")
                }
                Section("按模型统计 · 成功 / 失败") {
                    ForEach(stats.models) { row in LabeledContent(row.id,value:"\(row.success) / \(row.failed)") }
                }
            } else { Text("暂无已完成的模型请求").foregroundStyle(.secondary) }
        }.formStyle(.grouped)
    }
    var body: some View {
        VStack(spacing:0) {
            Picker("",selection:$store.tab) {
                Text("代理设置").tag(0)
                Text("模型列表").tag(2)
                Text("请求统计").tag(1)
            }.labelsHidden().pickerStyle(.segmented).frame(width:330).padding(.vertical,14)
            Divider()
            if let info = store.snapshot {
                if store.tab == 0 {
                    settings(info).disabled(store.saving)
                    Divider()
                    HStack {
                        Button("重置当前模型") { store.draft.profiles.removeValue(forKey:store.selected); store.notice = "" }.disabled(store.draft.profiles[store.selected] == nil)
                        Spacer()
                        Text(store.notice).font(.caption).foregroundStyle(.secondary)
                        Button("取消") { store.draft = info.config; store.notice = "" }.disabled(store.draft == info.config)
                        Button("保存") { store.save() }.keyboardShortcut(.defaultAction).disabled(store.draft == info.config)
                    }.padding(14).disabled(store.saving)
                } else if store.tab == 2 { ModelList(store:store,info:info) }
                else { metrics(info.stats) }
            } else { Spacer(); ProgressView(); Spacer() }
        }.frame(width:610,height:min(768, (NSScreen.main?.visibleFrame.height ?? 840) - 60)).background(Color(nsColor:.windowBackgroundColor))
    }
}
