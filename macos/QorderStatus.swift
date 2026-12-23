import AppKit

@MainActor
final class ProxyStatus: NSObject, NSApplicationDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let status = NSMenuItem(title: "Qoder Proxy", action: nil, keyEquivalent: "")
    private let cliInfoItem = NSMenuItem(title: "Qoder CLI · 检测中", action: nil, keyEquivalent: "")
    private let base = "http://127.0.0.1:8317/v1"
    private let panel = PanelStore()
    #if STANDALONE
    private let service = AppService()
    #else
    private let parent = getppid()
    private let label = "local.qorder.openapi"
    private var changingService = false
    #endif
    private var healthy: Bool?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        menu.addItem(status)
        cliInfoItem.isEnabled = false
        menu.addItem(cliInfoItem)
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
        #if STANDALONE
        add("登录 Qoder…", "person.crop.circle", #selector(login))
        add("登录时启动", "power", #selector(toggleLogin))
        menu.items.last?.state = service.loginState
        menu.addItem(.separator())
        #endif
        add("重启代理", "arrow.clockwise", #selector(restartProxy))
        add("关闭代理", "power", #selector(stopProxy))
        item.menu = menu

        // Event-driven status pushed over parent stdio pipe (0 HTTP polling, 0 idle timers).
        #if STANDALONE
        render(nil)
        #else
        render(parent > 1 ? true : nil)
        #endif
        panel.onSnapshotUpdate = { [weak self] snap in
            guard let self else { return }
            if self.healthy != true { self.render(true) }
            if let cli = snap.cliStatus {
                let authText = cli.logged_in == true
                    ? "已登录" + (cli.user_type.map { " (\($0))" } ?? "")
                    : (cli.logged_in == false ? "未登录" : "就绪")
                let verText = cli.version.map { "CLI \($0)" } ?? "Qoder CLI"
                let updText = (cli.update_available == true && cli.latest_version != nil)
                    ? " · 可升 \(cli.latest_version!)"
                    : ""
                self.cliInfoItem.title = "\(verText) · \(authText)\(updText)"
            }
        }
        panel.onHermesSetupResult = { [weak self] result in
            self?.report(result.ok ? "Hermes 接入完成" : "Hermes 接入失败", info: result.message)
        }
        #if STANDALONE
        service.onFailure = { [weak self] message in
            self?.render(false)
            self?.report("代理启动失败", info: message)
        }
        panel.sendCommand = { [weak self] line in self?.service.send(line) }
        service.start(panel)
        #else
        panel.start()
        #endif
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
        #if STANDALONE
        let file = service.state.appendingPathComponent("api-key")
        #else
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/state/qorder-local/api-key")
        #endif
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

    #if STANDALONE
    @objc private func login() { service.login() }
    @objc private func toggleLogin(_ sender: NSMenuItem) {
        do { try service.toggleLogin() }
        catch { report("无法更改登录项", info: error.localizedDescription) }
        sender.state = service.loginState
    }
    @objc private func restartProxy() {
        render(nil)
        service.restart(panel)
    }
    @objc private func stopProxy() { NSApp.terminate(nil) }
    func applicationWillTerminate(_ notification: Notification) { service.stop() }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { openSettings() }
        return true
    }
    #else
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

    #endif

    private func render(_ ok: Bool?) {
        healthy = ok
        let title = "Qoder Proxy · " + (ok == nil ? "检查中" : ok == true ? "运行中 (Native)" : "连接异常")
        let symbol = ok == nil ? "q.circle" : ok == true ? "q.circle.fill" : "exclamationmark.triangle.fill"
        status.title = title
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        image?.isTemplate = true
        item.button?.image = image
        item.button?.title = image == nil ? "Q" : ""
        item.button?.toolTip = title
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
