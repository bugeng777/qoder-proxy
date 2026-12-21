import AppKit

@MainActor
final class ProxyStatus: NSObject, NSApplicationDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let status = NSMenuItem(title: "Qoder Proxy", action: nil, keyEquivalent: "")
    private let base = "http://127.0.0.1:8317/v1"
    private let panel = PanelStore()
    private let parent = getppid()
    private let label = "local.qorder.openapi"
    private var changingService = false
    private var pending = false
    private var healthy: Bool?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 3
        config.connectionProxyDictionary = [:]
        return URLSession(configuration: config)
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        menu.addItem(status)
        menu.addItem(.separator())
        let address = menu.addItem(withTitle: base, action: #selector(copyAddress), keyEquivalent: "")
        address.target = self
        address.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "复制接口地址")
        address.toolTip = "复制接口地址"
        func add(_ title: String, _ symbol: String, _ action: Selector) {
            let entry = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            entry.target = self
            entry.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        }
        add("复制 API Key", "key", #selector(copyKey))
        menu.addItem(.separator())
        add("模型列表", "list.bullet", #selector(openModels))
        add("代理设置…", "slider.horizontal.3", #selector(openSettings))
        add("请求统计", "chart.bar", #selector(openStats))
        menu.addItem(.separator())
        add("一键接入 Hermes", "puzzlepiece.extension", #selector(setupHermes))
        menu.addItem(.separator())
        add("重启代理", "arrow.clockwise", #selector(restartProxy))
        add("关闭代理", "power", #selector(stopProxy))
        item.menu = menu
        render(nil)
        check()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            guard let button = self.item.button, let window = button.window else {
                NSLog("Menu bar button unavailable")
                return
            }
            NSLog("Menu bar frame=%@ visible=%d image=%d", NSStringFromRect(window.frame),
                  window.isVisible ? 1 : 0, button.image == nil ? 0 : 1)
        }
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.check() }
        }
        panel.onHermesSetupResult = { [weak self] result in
            self?.report(result.ok ? "Hermes 接入完成" : "Hermes 接入失败", info: result.message)
        }
        panel.start()
    }

    @objc private func openModels() { panel.show(2) }
    @objc private func openSettings() { panel.show(0) }
    @objc private func openStats() { panel.show(1) }
    @objc private func setupHermes() { panel.setupHermes() }

    @objc private func copyAddress() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(base, forType: .string)
    }

    @objc private func copyKey() {
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/state/qorder-local/api-key")
        guard let raw = try? String(contentsOf: file, encoding: .utf8),
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            report("无法读取 API Key")
            return
        }
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let board = NSPasteboard.general
        board.prepareForNewContents(with: .currentHostOnly)
        board.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
        if !board.setString(key, forType: .string) { report("复制失败") }
    }

    private func report(_ message: String, info: String? = nil) {
        let alert = NSAlert()
        alert.messageText = message
        if let info { alert.informativeText = info }
        alert.runModal()
    }

    @objc private func restartProxy() {
        control(["kickstart", "-k", "gui/\(getuid())/\(label)"])
    }

    @objc private func stopProxy() {
        control(["remove", label])
    }

    private func control(_ arguments: [String]) {
        guard !changingService, parent > 1, getppid() == parent else { return }
        changingService = true
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        task.arguments = arguments
        task.standardInput = FileHandle.nullDevice
        task.terminationHandler = { process in
            DispatchQueue.main.async {
                if process.terminationStatus != 0 {
                    self.changingService = false
                    self.report("代理操作失败")
                }
            }
        }
        do { try task.run() } catch {
            changingService = false
            report("无法调用 launchctl")
        }
    }

    private func check() {
        guard parent > 1, getppid() == parent else { NSApp.terminate(nil); return }
        guard !pending else { return }
        pending = true
        let url = URL(string: "http://127.0.0.1:8317/health")!
        session.dataTask(with: url) { data, response, _ in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Bool]
            let ok = (response as? HTTPURLResponse)?.statusCode == 200 && json?["ok"] == true
            DispatchQueue.main.async {
                self.pending = false
                if self.healthy != ok { self.render(ok) }
            }
        }.resume()
    }

    private func render(_ ok: Bool?) {
        healthy = ok
        let title = "Qoder Proxy · " + (ok == nil ? "检查中" : ok == true ? "运行中" : "连接异常")
        let symbol = ok == nil ? "q.circle" : ok == true ? "q.circle.fill" : "exclamationmark.triangle.fill"
        status.title = title
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        image?.isTemplate = true
        item.button?.image = image
        item.button?.title = image == nil ? "Q" : ""
        item.button?.toolTip = title
        NSLog("%@ visible=%d window=%d", title, item.isVisible ? 1 : 0, item.button?.window?.windowNumber ?? -1)
    }
}

@main
struct MenuBarApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = ProxyStatus()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
