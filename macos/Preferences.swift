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
    var total: Int?
    var successRate: Double?
    var avgMs, p50Ms, minMs, maxMs, lastMs: Int?
    var lastOk: Bool?
    var lastAt: String?
    var toolRequests, toolRetries, totalRetries: Int?
    var toolRetryRate: Double?
    var totalCredits, avgCredits, lastCredits: Double?

    var totalCount: Int { total ?? (success + failed) }
    var computedSuccessRate: Double? {
        if let successRate { return successRate }
        let n = totalCount
        return n > 0 ? (Double(success) / Double(n)) * 100.0 : nil
    }
}
struct Totals: Decodable {
    var total, success, failed: Int
    var successRate: Double?
    var avgMs: Int?
    var toolRequests, toolRetries: Int
    var toolRetryRate: Double?
    var totalCredits: Double?
}
struct Latest: Decodable {
    var model: String
    var ok: Bool
    var ms: Int
    var tools, retries: Int?
    var credits: Double?
    var thinking, reasoningEffort: String?
    var thinkingBudget, contextWindow, maxOutputTokens: Int?
}
struct Metrics: Decodable {
    var started: Double
    var since, updatedAt: String?
    var active, waiting, success, failed: Int
    var totals: Totals?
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
struct CliStatusInfo: Decodable {
    var logged_in: Bool?
    var version: String?
    var auth_source: String?
    var user_type: String?
    var login_method: String?
    var update_available: Bool?
    var latest_version: String?
    var updating: Bool?
}
struct Snapshot: Decodable {
    var models: [Available]
    var config: Configuration
    var stats: Metrics
    var probe: ProbeStatus?
    var cliStatus: CliStatusInfo?
    var saved: Bool
    var error: String?
    var hermesResult: HermesSetupResult?
}

@MainActor
final class PanelStore: NSObject, ObservableObject, NSWindowDelegate {
    @Published var snapshot: Snapshot?
    @Published var draft = Configuration() { didSet { if oldValue != draft { notice = "" } } }
    @Published var selected = "auto"
    @Published var tab = 0
    @Published var notice = ""
    @Published var saving = false
    var onHermesSetupResult: ((HermesSetupResult) -> Void)?
    var onSnapshotUpdate: ((Snapshot) -> Void)?
    private var window: NSWindow?

    var sendCommand: ((String) -> Void)?
    private func send(_ line: String) {
        if let sendCommand { sendCommand(line) }
        else { print(line); fflush(stdout) }
    }

    func start() {
        DispatchQueue.global(qos: .utility).async {
            // Blocks in kernel pipe at 0% CPU until parent pushes a state snapshot or exits.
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
        onSnapshotUpdate?(value)
    }

    func refreshIfVisible() { if window?.isVisible == true { refresh() } }
    func refresh() { send("{\"windowOpen\":true}") }
    func setupHermes() { send("{\"setupHermes\":true}") }
    func resetStats() { send("{\"resetStats\":true}") }
    func checkCliUpdate() { send("{\"checkCliUpdate\":true}") }
    func updateCli() { send("{\"updateCli\":true}") }
    func probeModels(force: Bool = false) {
        send("{\"probeModels\":true,\"force\":\(force ? "true" : "false")}")
    }
    func save() {
        guard let data = try? JSONEncoder().encode(["save":draft]) else { return }
        saving = true
        notice = ""
        send(String(decoding:data,as:UTF8.self))
    }

    func windowWillClose(_ notification: Notification) {
        // Unsubscribe per-request UI pushes and release SwiftUI view graph / Metal backing store when closed!
        send("{\"windowOpen\":false}")
        window?.contentViewController = nil
        window = nil
    }

    func show(_ page: Int) {
        tab = page
        if window == nil {
            let controller = NSHostingController(rootView: PreferencesView(store:self))
            let panel = NSWindow(contentViewController:controller)
            panel.title = "Qoder Proxy"
            panel.styleMask = [.titled,.closable,.miniaturizable]
            panel.isReleasedWhenClosed = false
            panel.delegate = self
            panel.center()
            window = panel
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
                    let cliVer = info.cliStatus?.version ?? info.probe?.probed_cli_version ?? info.probe?.last_cli_version
                    let verPart = cliVer.map { "CLI \($0) · " } ?? ""
                    Text(probedAt.map { "\(verPart)每日自动重测 · 最近实测 \($0)" }
                         ?? "\(verPart)每日检测版本变化自动重测")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                if info.cliStatus?.update_available == true, let latest = info.cliStatus?.latest_version {
                    Button(info.cliStatus?.updating == true ? "升级中…" : "升级 CLI (\(latest))") {
                        store.updateCli()
                    }
                    .controlSize(.small)
                    .disabled(info.cliStatus?.updating == true)
                }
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

private func formatDurationMs(_ ms: Int) -> String {
    if ms < 1000 { return "\(ms)ms" }
    if ms < 60_000 { return String(format: "%.1fs", Double(ms) / 1000.0) }
    let mins = ms / 60_000
    let secs = Double(ms % 60_000) / 1000.0
    return String(format: "%dm%.0fs", mins, secs)
}

private func formatPercent(_ value: Double) -> String {
    if value >= 99.95 { return "100%" }
    if value <= 0.04 { return "0%" }
    return String(format: "%.1f%%", value)
}

private func formatIsoShort(_ iso: String?) -> String? {
    guard let iso else { return nil }
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    guard let date else { return nil }
    let fmt = DateFormatter()
    fmt.dateFormat = "MM-dd HH:mm"
    return fmt.string(from: date)
}

enum StatsSort: String, CaseIterable, Identifiable {
    case calls = "调用次数"
    case speed = "平均耗时"
    case stability = "成功率"
    case retries = "工具重试率"
    var id: String { rawValue }
}

struct StatSummaryCard: View {
    let title: String
    let value: String
    var detail: String? = nil
    var tint: Color = .primary

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 10.5)).foregroundStyle(.secondary)
            Text(value).font(.system(size: 16, weight: .semibold, design: .rounded)).foregroundStyle(tint).monospacedDigit()
            if let detail {
                Text(detail).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.15), lineWidth: 1))
    }
}

struct ModelStatsView: View {
    @ObservedObject var store: PanelStore
    let info: Snapshot
    @State private var sortBy: StatsSort = .calls
    @State private var confirmReset = false

    private var sortedRows: [Counts] {
        let rows = info.stats.models
        switch sortBy {
        case .calls:
            return rows.sorted { ($0.totalCount, -($0.avgMs ?? Int.max)) > ($1.totalCount, -($1.avgMs ?? Int.max)) }
        case .speed:
            return rows.sorted { ($0.avgMs ?? Int.max) < ($1.avgMs ?? Int.max) }
        case .stability:
            return rows.sorted { ($0.computedSuccessRate ?? -1, $0.totalCount) > ($1.computedSuccessRate ?? -1, $1.totalCount) }
        case .retries:
            return rows.sorted { ($0.toolRetryRate ?? -1, $0.toolRequests ?? 0) > ($1.toolRetryRate ?? -1, $1.toolRequests ?? 0) }
        }
    }

    private func successTint(_ rate: Double?) -> Color {
        guard let rate else { return .secondary }
        if rate >= 95 { return .green }
        if rate >= 80 { return .orange }
        return .red
    }

    private func latencyTint(_ ms: Int?) -> Color {
        guard let ms else { return .secondary }
        if ms <= 8000 { return .green }
        if ms <= 20000 { return .blue }
        return .orange
    }

    private func retryTint(_ rate: Double?) -> Color {
        guard let rate else { return .secondary }
        if rate == 0 { return .green }
        if rate <= 10 { return .orange }
        return .red
    }

    var body: some View {
        let stats = info.stats
        let totals = stats.totals
        let totalCalls = totals?.total ?? (stats.success + stats.failed)
        let totalSuccess = totals?.success ?? stats.success
        let totalFailed = totals?.failed ?? stats.failed
        let overallSuccess = totals?.successRate ?? (totalCalls > 0 ? Double(totalSuccess) / Double(totalCalls) * 100.0 : nil)
        let overallAvg = totals?.avgMs
        let overallToolReqs = totals?.toolRequests ?? 0
        let overallToolRetries = totals?.toolRetries ?? 0
        let overallRetryRate = totals?.toolRetryRate
        let rows = sortedRows

        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(spacing: 8) {
                    StatSummaryCard(
                        title: "累计调用",
                        value: "\(totalCalls)",
                        detail: "\(totalSuccess) 成功 / \(totalFailed) 失败"
                    )
                    StatSummaryCard(
                        title: "综合成功率",
                        value: overallSuccess.map(formatPercent) ?? "—",
                        detail: "本次 \(stats.success)/\(stats.success + stats.failed)",
                        tint: successTint(overallSuccess)
                    )
                    StatSummaryCard(
                        title: "全局平均耗时",
                        value: overallAvg.map(formatDurationMs) ?? "—",
                        detail: "并发 \(stats.active) · 排队 \(stats.waiting)",
                        tint: latencyTint(overallAvg)
                    )
                    StatSummaryCard(
                        title: "工具重试率",
                        value: overallRetryRate.map(formatPercent) ?? "—",
                        detail: overallToolReqs > 0 ? "\(overallToolRetries) / \(overallToolReqs) 次工具调用" : "暂无工具调用",
                        tint: retryTint(overallRetryRate)
                    )
                }
                HStack(spacing: 6) {
                    Text("排序").font(.caption).foregroundStyle(.secondary)
                    ForEach(StatsSort.allCases) { item in
                        let active = sortBy == item
                        Button(item.rawValue) { sortBy = item }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: active ? .semibold : .regular))
                            .foregroundStyle(active ? Color.white : Color.secondary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 3.5)
                            .background(active ? Color.accentColor : Color.secondary.opacity(0.12), in: Capsule())
                    }
                    Spacer()
                    Button("清空统计") { confirmReset = true }
                        .controlSize(.small)
                        .disabled(totalCalls == 0)
                        .confirmationDialog("确定清空所有累计模型统计？", isPresented: $confirmReset) {
                            Button("清空统计", role: .destructive) { store.resetStats() }
                            Button("取消", role: .cancel) {}
                        } message: {
                            Text("将重置按模型的平均耗时、成功率和工具重试率历史数据。")
                        }
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            Divider()
            ScrollView {
                VStack(spacing: 0) {
                    if rows.isEmpty {
                        VStack(spacing: 6) {
                            Text("暂无模型请求记录").foregroundStyle(.secondary)
                            Text("发起任意对话后，这里将按模型统计平均耗时、成功率和工具重试率。")
                                .font(.caption).foregroundStyle(.tertiary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        ForEach(rows) { row in
                            let rate = row.computedSuccessRate
                            let toolReqs = row.toolRequests ?? 0
                            let toolRetries = row.toolRetries ?? 0
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    Text(row.id)
                                        .font(.system(size: 13, weight: .medium, design: .monospaced))
                                        .lineLimit(1)
                                    if info.config.defaultModel == row.id {
                                        CapPill(text: "默认", tint: .accentColor)
                                    }
                                    CapPill(text: "\(row.totalCount) 次", tint: .secondary)
                                    Spacer()
                                    if let lastAt = formatIsoShort(row.lastAt) {
                                        Text(lastAt).font(.system(size: 10.5)).foregroundStyle(.tertiary).monospacedDigit()
                                    }
                                    Button("设置") {
                                        store.selected = row.id
                                        store.tab = 0
                                    }
                                    .buttonStyle(.borderless)
                                    .font(.system(size: 11.5))
                                }
                                HStack(spacing: 6) {
                                    if let rate {
                                        CapPill(
                                            text: "成功 \(formatPercent(rate))",
                                            systemImage: rate >= 95 ? "checkmark.circle" : "exclamationmark.triangle",
                                            tint: successTint(rate)
                                        )
                                    }
                                    if let avg = row.avgMs {
                                        let p50Part = row.p50Ms.map { " · P50 \(formatDurationMs($0))" } ?? ""
                                        CapPill(
                                            text: "均 \(formatDurationMs(avg))\(p50Part)",
                                            systemImage: "gauge.with.needle",
                                            tint: latencyTint(avg)
                                        )
                                    }
                                    if toolReqs > 0, let retryRate = row.toolRetryRate {
                                        CapPill(
                                            text: retryRate == 0
                                                ? "工具 0% 重试 (\(toolReqs))"
                                                : "工具重试 \(formatPercent(retryRate)) (\(toolRetries)/\(toolReqs))",
                                            systemImage: "arrow.triangle.2.circlepath",
                                            tint: retryTint(retryRate)
                                        )
                                    } else {
                                        CapPill(text: "无工具调用", tint: .secondary)
                                    }
                                    if let cred = row.totalCredits, cred > 0 {
                                        CapPill(text: String(format: "积分 %.2f", cred), tint: .indigo)
                                    }
                                    Spacer()
                                }
                                HStack(spacing: 10) {
                                    Text("成功 \(row.success) / 失败 \(row.failed)")
                                    if let minMs = row.minMs, let maxMs = row.maxMs {
                                        Text("最快 \(formatDurationMs(minMs)) · 最慢 \(formatDurationMs(maxMs))")
                                    }
                                    if let lastMs = row.lastMs {
                                        Text("最近 \(formatDurationMs(lastMs))")
                                    }
                                }
                                .font(.system(size: 10.5))
                                .foregroundStyle(.secondary)
                                .monospacedDigit()
                            }
                            .padding(.vertical, 9)
                            if row.id != rows.last?.id { Divider() }
                        }
                    }

                    if let last = stats.last {
                        Divider().padding(.top, 8)
                        VStack(alignment: .leading, spacing: 5) {
                            HStack {
                                Text("最近一次请求 · 代理传参").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                Spacer()
                                Text("\(last.model) · \(last.ok ? "成功" : "失败") · \(formatDurationMs(last.ms))")
                                    .font(.caption).foregroundStyle(last.ok ? .green : .red).monospacedDigit()
                            }
                            HStack(spacing: 12) {
                                Text("思考：\(last.thinking ?? "默认")/\(last.reasoningEffort ?? "默认")")
                                Text("窗口：\(last.contextWindow.map(formatTokenShort) ?? "默认")")
                                Text("输出：\(last.maxOutputTokens.map(formatTokenShort) ?? "默认")")
                                if let t = last.tools, t > 0 {
                                    Text("工具：\(t)（重试 \(last.retries ?? 0)）")
                                }
                            }
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 10)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 4)
            }
            .background(Color(nsColor: .controlBackgroundColor))
            Divider()
            HStack {
                let sinceText = formatIsoShort(stats.since).map { "统计自 \($0) 起持久化累计（重启不丢失）" } ?? "持久化累计统计（重启不丢失）"
                Text(sinceText).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text("本次启动 \(Date(timeIntervalSince1970: stats.started / 1000).formatted(date: .omitted, time: .shortened))")
                    .font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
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
                    ForEach(["auto","none","low","medium","high","xhigh","max","ultracode"],id:\.self) { effort in
                        Text([
                            "auto":"自动 (auto)",
                            "none":"关闭 (none)",
                            "low":"低 (low)",
                            "medium":"中 (medium)",
                            "high":"高 (high)",
                            "xhigh":"超高 (xhigh)",
                            "max":"最高 (max)",
                            "ultracode":"极客编码 (ultracode)"
                        ][effort]!).tag(Optional(effort))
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
                else { ModelStatsView(store:store,info:info) }
            } else { Spacer(); ProgressView(); Spacer() }
        }.frame(width:610,height:min(768, (NSScreen.main?.visibleFrame.height ?? 840) - 60)).background(Color(nsColor:.windowBackgroundColor))
    }
}
