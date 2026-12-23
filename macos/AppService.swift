import AppKit
import ServiceManagement

@MainActor
final class AppService {
    private let home = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory())
    private let bin = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS")
    private let resources = Bundle.main.resourceURL!
    private let fm = FileManager.default
    private var process: Process?
    private var commands: FileHandle?
    var onFailure: ((String) -> Void)?
    var state: URL { home.appendingPathComponent(".local/state/qorder-local") }
    private var cli: URL {
        let installed = home.appendingPathComponent(".local/bin/qodercli")
        return fm.isExecutableFile(atPath: installed.path) ? installed : bin.appendingPathComponent("qodercli")
    }

    var loginState: NSControl.StateValue {
        SMAppService.mainApp.status == .enabled ? .on : .off
    }
    func toggleLogin() throws {
        let app = SMAppService.mainApp
        if app.status == .enabled { try app.unregister() }
        else {
            try app.register()
            if app.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        }
    }

    func login() {
        let script = resources.appendingPathComponent("Login.command")
        NSWorkspace.shared.open([script], withApplicationAt: URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app"), configuration: NSWorkspace.OpenConfiguration(), completionHandler: nil)
    }

    private func migrateLegacyJob() throws {
        let old = home.appendingPathComponent("Library/LaunchAgents/local.qorder.openapi.plist")
        guard let job = NSDictionary(contentsOf: old),
              job["Label"] as? String == "local.qorder.openapi",
              let args = job["ProgramArguments"] as? [String],
              args.contains(where: { $0.hasSuffix("/clean/local.js") || $0.hasSuffix("/qorder-proxyd") })
        else { return }
        let alert = NSAlert()
        alert.messageText = "检测到旧版 Qoder Proxy 登录任务"
        alert.informativeText = "旧任务可能占用 8317 端口。迁移会停止旧任务，将其配置备份到 ~/.local/state/qorder-local，并保留密钥、设置和统计。新 App 的登录启动可在菜单中开启。"
        alert.addButton(withTitle: "迁移并启动")
        alert.addButton(withTitle: "保留旧任务")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let backup = state.appendingPathComponent("local.qorder.openapi-\(UUID().uuidString).plist.bak")
        try fm.moveItem(at: old, to: backup)
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        task.arguments = ["bootout", "gui/\(getuid())/local.qorder.openapi"]
        task.standardError = FileHandle.nullDevice
        try task.run()
        task.waitUntilExit()
    }

    func start(_ panel: PanelStore) {
        do {
            umask(0o077)
            signal(SIGPIPE, SIG_IGN)
            let work = state.appendingPathComponent("work")
            try fm.createDirectory(at: work, withIntermediateDirectories: true)
            let key = state.appendingPathComponent("api-key")
            if !fm.fileExists(atPath: key.path) {
                var rng = SystemRandomNumberGenerator()
                let token = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &rng)) }.joined()
                try Data(token.utf8).write(to: key, options: .withoutOverwriting)
            }
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: key.path)
            try migrateLegacyJob()
            let child = Process()
            let input = Pipe(), output = Pipe()
            child.executableURL = bin.appendingPathComponent("qorder-proxyd")
            child.arguments = ["--quiet", "--state-dir", state.path, "--repo-root", resources.path, "--cli-command", cli.path]
            child.currentDirectoryURL = work
            var env = ProcessInfo.processInfo.environment
            env["QORDER_APP_STDIO"] = "1"
            env["HOME"] = home.path
            env["PATH"] = bin.path + ":/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
            child.environment = env
            child.standardInput = input
            child.standardOutput = output
            let log = state.appendingPathComponent("error.log")
            if !fm.fileExists(atPath: log.path) { try Data().write(to: log, options: .withoutOverwriting) }
            let errors = try FileHandle(forWritingTo: log)
            try errors.seekToEnd()
            child.standardError = errors
            child.terminationHandler = { [weak self] task in
                DispatchQueue.main.async {
                    guard let self, self.process === task else { return }
                    self.process = nil
                    self.commands = nil
                    self.onFailure?("请检查 8317 端口是否被占用，或查看 \(log.path) 后从菜单重启代理。")
                }
            }
            try child.run()
            process = child
            commands = input.fileHandleForWriting
            let reader = output.fileHandleForReading
            DispatchQueue.global(qos: .utility).async { [weak self] in
                var buffer = Data()
                while true {
                    let bytes = reader.availableData
                    if bytes.isEmpty { break }
                    buffer.append(bytes)
                    while let end = buffer.firstIndex(of: 10) {
                        let line = buffer[..<end]
                        defer { buffer.removeSubrange(...end) }
                        guard let snapshot = try? JSONDecoder().decode(Snapshot.self, from: line) else { continue }
                        DispatchQueue.main.async { [weak self] in
                            if self?.process === child { panel.receive(snapshot) }
                        }
                    }
                }
            }
            panel.refreshIfVisible()
        } catch { onFailure?(error.localizedDescription) }
    }

    func send(_ line: String) {
        try? commands?.write(contentsOf: Data((line + "\n").utf8))
    }

    func stop() {
        guard let child = process else { return }
        process = nil
        try? commands?.close()
        commands = nil
        // Bound shutdown even if an upstream CLI operation is still outstanding.
        for _ in 0..<40 where child.isRunning { usleep(10000) }
        if child.isRunning { child.terminate() }
    }

    func restart(_ panel: PanelStore) {
        stop()
        start(panel)
    }
}
