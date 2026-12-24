import AppKit
import ServiceManagement

/// 登录只启动菜单栏应用。注册由菜单或安装时的显式命令触发，不在普通启动时
/// 重写系统设置，避免用户在「登录项」里关闭后下次又被自动打开。
@MainActor final class LoginItem: NSObject, NSMenuDelegate {
    static let shared = LoginItem()
    private let service = SMAppService.mainApp
    private let item = NSMenuItem()

    func attach(to menu: NSMenu) {
        item.target = self
        item.action = #selector(toggle)
        menu.addItem(item)
        refreshMenuItem()
    }

    func refreshMenuItem() {
        let status = service.status
        item.title = status == .requiresApproval ? "登录时自动启动（前往系统允许）…" : "登录时自动启动"
        item.state = status == .enabled ? .on : (status == .requiresApproval ? .mixed : .off)
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshMenuItem()
    }

    private func setEnabled(_ enabled: Bool) throws {
        let current = service.status
        if enabled {
            if current != .enabled && current != .requiresApproval { try service.register() }
        } else if current == .enabled || current == .requiresApproval {
            try service.unregister()
        }
    }

    @objc private func toggle() {
        do {
            try setEnabled(service.status != .enabled)
            if service.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        } catch {
            let alert = NSAlert()
            alert.messageText = "未能更改登录启动设置"
            alert.informativeText = error.localizedDescription
            alert.addButton(withTitle: "打开登录项")
            alert.addButton(withTitle: "取消")
            if alert.runModal() == .alertFirstButtonReturn { SMAppService.openSystemSettingsLoginItems() }
        }
    }

    // 只处理明确的本机维护命令；查询 / 注册无需启动面板、快捷键或 Paseo 服务。
    func handleCommand() {
        let args = CommandLine.arguments
        guard args.count == 2, ["--login-status", "--enable-login", "--disable-login"].contains(args[1]) else { return }
        do {
            if args[1] != "--login-status" {
                let installed = FileManager.default.homeDirectoryForCurrentUser
                    .appendingPathComponent("Applications/Better Paseo Launcher.app")
                guard Bundle.main.bundleURL.standardizedFileURL.path == installed.standardizedFileURL.path else {
                    fputs("请使用已安装的 Launcher 设置登录项。\n", stderr)
                    exit(1)
                }
                try setEnabled(args[1] == "--enable-login")
            }
            let status = service.status
            switch status {
            case .enabled: print("enabled")
            case .notRegistered: print("notRegistered")
            case .requiresApproval: print("requiresApproval")
            case .notFound: print("notFound")
            @unknown default: print("unknown")
            }
            if args[1] == "--enable-login" && status != .enabled { exit(2) }
            if args[1] == "--disable-login" && status != .notRegistered { exit(2) }
            exit(0)
        } catch {
            fputs("登录项操作失败：\(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }
}
