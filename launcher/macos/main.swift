import AppKit
import WebKit

@main
struct Launcher {
    @MainActor static func main() {
        // 退出或超时时另一端可能已经关闭，交给 write 的错误处理而非让 SIGPIPE 终止菜单栏应用。
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        LoginItem.shared.handleCommand()
        let smoke = CommandLine.arguments.contains("--smoke")
        guard let entry = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web") else {
            fputs("Missing local composer\n", stderr)
            exit(1)
        }
        let host = ComposerHost(entry: entry, smoke: smoke)
        let launcher = LauncherDelegate(content: host.web, smoke: smoke,
            onShow: { host.setVisible(true) }, onHide: { host.setVisible(false) })
        host.launcher = launcher
        app.delegate = launcher
        if smoke {
            // 不从外部接受 URL、脚本或请求参数，超时只报告简单状态。
            DispatchQueue.main.asyncAfter(deadline: .now() + 36) {
                fputs("Panel or read-only Paseo request timed out\n", stderr)
                exit(1)
            }
        }
        DispatchQueue.main.async { host.load() }
        withExtendedLifetime(launcher) { app.run() }
    }
}
