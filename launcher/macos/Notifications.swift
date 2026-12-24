import AppKit
import Foundation
import UserNotifications

/// 打开本机 Paseo 桌面版；提供合法的 serverId 与 agentId 时，通过官方 paseo:// 深链直达该会话。
@MainActor enum PaseoAppLauncher {
    private static let desktopBundleId = "sh.paseo.desktop"
    private static let appURL = URL(fileURLWithPath: "/Applications/Paseo.app")

    static var isDesktopRunning: Bool {
        !NSRunningApplication.runningApplications(withBundleIdentifier: desktopBundleId).isEmpty
    }

    static func isSafeIdentifier(_ value: String?) -> Bool {
        guard let value, !value.isEmpty, value.count <= 128 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57)     // 0-9
                || (scalar.value >= 65 && scalar.value <= 90)  // A-Z
                || (scalar.value >= 97 && scalar.value <= 122) // a-z
                || scalar.value == 95 || scalar.value == 45    // _ -
        }
    }

    static func open(serverId: String? = nil, agentId: String? = nil) {
        if isSafeIdentifier(serverId), isSafeIdentifier(agentId),
           let serverId, let agentId,
           let deepLink = URL(string: "paseo://h/\(serverId)/agent/\(agentId)") {
            NSWorkspace.shared.open(deepLink)
            return
        }
        if FileManager.default.fileExists(atPath: appURL.path) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: config)
        } else if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: desktopBundleId) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: url, configuration: config)
        }
    }
}

/// 负责在 Paseo 桌面版关闭期间，监听本机守护进程的完成/审批/报错事件并弹出原生 macOS 通知；
/// 点击通知直接拉起 Paseo 并定位到对应任务。Paseo 桌面版已在运行时不重复弹窗。
@MainActor final class TaskNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = TaskNotifier()
    private static let enabledKey = "taskNotificationsEnabled"

    private let item = NSMenuItem()
    private var smoke = false
    private var authStatus: UNAuthorizationStatus = .notDetermined
    private var watcher: Process?
    private var watcherInput: Pipe?
    private var watcherOutput: Pipe?
    private var buffer = Data()
    private var restartWork: DispatchWorkItem?

    private var canUseNotificationCenter: Bool {
        !smoke && Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    var enabled: Bool {
        get {
            if UserDefaults.standard.object(forKey: Self.enabledKey) == nil { return true }
            return UserDefaults.standard.bool(forKey: Self.enabledKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.enabledKey)
        }
    }

    func configure(smoke: Bool) {
        self.smoke = smoke
        guard canUseNotificationCenter else { return }
        UNUserNotificationCenter.current().delegate = self
        refreshAuthorizationStatus()
        if enabled { startWatcher() }
    }

    func attach(to menu: NSMenu) {
        item.target = self
        item.action = #selector(toggle)
        menu.addItem(item)
        refreshMenuItem()
    }

    func refreshMenuItem() {
        refreshAuthorizationStatus()
        applyMenuState()
    }

    private func applyMenuState() {
        if enabled && authStatus == .denied {
            item.title = "后台任务通知（前往系统允许）…"
            item.state = .mixed
        } else {
            item.title = "后台任务通知"
            item.state = enabled ? .on : .off
        }
    }

    private func refreshAuthorizationStatus() {
        guard canUseNotificationCenter else { return }
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                self.authStatus = settings.authorizationStatus
                self.applyMenuState()
            }
        }
    }

    /// 仅在用户主动派发任务或开启开关时申请系统通知权限，避免登录启动时突兀弹窗。
    func onUserActivity(requestPermission: Bool) {
        guard canUseNotificationCenter, enabled else { return }
        if requestPermission { requestPermissionIfNeeded() }
        wakeWatcher()
    }

    private func requestPermissionIfNeeded() {
        guard canUseNotificationCenter else { return }
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                self.authStatus = settings.authorizationStatus
                self.applyMenuState()
                guard settings.authorizationStatus == .notDetermined else { return }
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
                    DispatchQueue.main.async { self.refreshAuthorizationStatus() }
                }
            }
        }
    }

    @objc private func toggle() {
        if enabled && authStatus == .denied {
            openNotificationSettings()
            return
        }
        enabled.toggle()
        if enabled {
            requestPermissionIfNeeded()
            startWatcher()
        } else {
            stop()
        }
        applyMenuState()
    }

    private func openNotificationSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
            NSWorkspace.shared.open(url)
        }
    }

    func wakeWatcher() {
        guard canUseNotificationCenter, enabled else { return }
        guard let watcher, watcher.isRunning, let writer = watcherInput?.fileHandleForWriting else {
            startWatcher()
            return
        }
        try? writer.write(contentsOf: Data("wake\n".utf8))
    }

    func stop() {
        restartWork?.cancel()
        restartWork = nil
        watcherOutput?.fileHandleForReading.readabilityHandler = nil
        try? watcherInput?.fileHandleForWriting.close()
        if let watcher, watcher.isRunning { watcher.terminate() }
        watcher = nil
        watcherInput = nil
        watcherOutput = nil
        buffer.removeAll(keepingCapacity: false)
    }

    private func startWatcher() {
        guard canUseNotificationCenter, enabled else { return }
        if let watcher, watcher.isRunning { return }
        guard let node = Bundle.main.object(forInfoDictionaryKey: "LauncherNode") as? String,
              node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node),
              let script = Bundle.main.url(forResource: "bridge", withExtension: "cjs") else {
            return
        }

        stop()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [script.path, "--watch"]
        process.currentDirectoryURL = script.deletingLastPathComponent()
        var env = ProcessInfo.processInfo.environment.filter { ["HOME", "USER", "TMPDIR", "LANG"].contains($0.key) }
        env["PATH"] = URL(fileURLWithPath: node).deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
        process.environment = env

        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = FileHandle.nullDevice

        stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            DispatchQueue.main.async { self?.consumeOutput(chunk) }
        }
        process.terminationHandler = { [weak self] terminated in
            DispatchQueue.main.async {
                guard let self, self.watcher === terminated else { return }
                self.watcher = nil
                self.watcherInput = nil
                self.watcherOutput?.fileHandleForReading.readabilityHandler = nil
                self.watcherOutput = nil
                guard self.enabled else { return }
                let retry = DispatchWorkItem { [weak self] in self?.startWatcher() }
                self.restartWork = retry
                DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: retry)
            }
        }

        do {
            try process.run()
            self.watcher = process
            self.watcherInput = stdinPipe
            self.watcherOutput = stdoutPipe
        } catch {
            stdoutPipe.fileHandleForReading.readabilityHandler = nil
        }
    }

    private func consumeOutput(_ chunk: Data) {
        buffer.append(chunk)
        let newline = Data([0x0A])
        while let range = buffer.range(of: newline) {
            let lineData = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
            buffer.removeSubrange(buffer.startIndex..<range.upperBound)
            if !lineData.isEmpty { handleLine(lineData) }
        }
        if buffer.count > 65536 { buffer.removeAll(keepingCapacity: false) }
    }

    private func handleLine(_ data: Data) {
        guard enabled, !PaseoAppLauncher.isDesktopRunning else { return }
        guard let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              payload["type"] as? String == "attention",
              let title = payload["title"] as? String,
              let body = payload["body"] as? String,
              let agentId = payload["agentId"] as? String,
              PaseoAppLauncher.isSafeIdentifier(agentId) else {
            return
        }

        let content = UNMutableNotificationContent()
        content.title = title
        if let subtitle = payload["subtitle"] as? String, !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.body = body
        content.sound = .default
        let serverId = payload["serverId"] as? String ?? ""
        content.userInfo = ["serverId": serverId, "agentId": agentId]
        let id = "paseo-\(agentId)-\(UUID().uuidString)"
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let serverId = info["serverId"] as? String
        let agentId = info["agentId"] as? String
        DispatchQueue.main.async {
            PaseoAppLauncher.open(serverId: serverId, agentId: agentId)
            completionHandler()
        }
    }
}
