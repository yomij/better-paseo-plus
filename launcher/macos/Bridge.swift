import Foundation
import WebKit

/// 每次请求使用独立的本机进程，不开 HTTP 端口。消息只经 stdin/stdout 传递，
/// 不进入进程参数、文件、shell 或日志。后台线程独立读写，避免大图堵塞管道。
private enum LocalBridge {
    static func run(_ input: Data, timeout: Double, ensureLocal: Bool) -> [String: Any] {
        let failure: [String: Any] = ["ok": false, "error": "无法连接本机 Paseo，请检查桌面端是否已启动。"]
        guard let node = Bundle.main.object(forInfoDictionaryKey: "LauncherNode") as? String,
              node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node),
              let script = Bundle.main.url(forResource: "bridge", withExtension: "cjs") else {
            return ["ok": false, "error": "缺少本机 Node 或组件，请重新安装 Launcher。"]
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = ensureLocal ? [script.path, "--ensure-local"] : [script.path]
        process.currentDirectoryURL = script.deletingLastPathComponent()
        var env = ProcessInfo.processInfo.environment.filter { ["HOME", "USER", "TMPDIR", "LANG"].contains($0.key) }
        env["PATH"] = URL(fileURLWithPath: node).deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
        process.environment = env
        let stdin = Pipe(), stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return failure }

        let deadline = DispatchWorkItem {
            if process.isRunning { process.terminate() }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline)
        defer { deadline.cancel() }
        DispatchQueue.global().async {
            let writer = stdin.fileHandleForWriting
            defer { try? writer.close() }
            try? writer.write(contentsOf: input)
        }
        let data = stdout.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              reply["ok"] is Bool else {
            return ["ok": false, "error": "请求未确认，请先在 Paseo 中检查结果。"]
        }
        return reply
    }
}

@MainActor final class ComposerHost: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private let entry: URL
    private let smoke: Bool
    private let queue = OperationQueue()
    private var visible = false
    let web: WKWebView
    weak var launcher: LauncherDelegate?

    init(entry: URL, smoke: Bool) {
        self.entry = entry
        self.smoke = smoke
        queue.maxConcurrentOperationCount = 3
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let surface: String
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            surface = "liquid-glass"
        } else {
            surface = "vibrancy"
        }
        #else
        surface = "vibrancy"
        #endif
        config.userContentController.addUserScript(WKUserScript(
            source: "document.documentElement.dataset.surface = '\(surface)';",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.navigationDelegate = self
        web.allowsLinkPreview = false
        // 允许底层原生毛玻璃视图（macOS 26 NSGlassEffectView / macOS 13+ NSVisualEffectView）透出。
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "paseo")
    }

    func load() {
        web.loadFileURL(entry, allowingReadAccessTo: entry.deletingLastPathComponent())
    }

    func setVisible(_ show: Bool) {
        visible = show
        if !web.isLoading {
            web.evaluateJavaScript(show ? "window.launcherShow()" : "window.launcherHide()")
        }
    }

    // 即使粘贴网址、拖入其他文件，也不允许导航或从子页面调用有权限的桥。
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == entry ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if smoke {
            launcher?.present()
            verifyPanel()
        } else if visible {
            setVisible(true)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == entry, message.webView === web,
              let request = message.body as? [String: Any], let op = request["op"] as? String else {
            return replyHandler(nil, "无法识别本地请求")
        }
        if op == "hide" {
            launcher?.dismiss()
            return replyHandler(["ok": true], nil)
        }
        if op == "open" {
            guard !smoke else { return replyHandler(["ok": true], nil) }
            launcher?.openPaseo()
            return replyHandler(["ok": true], nil)
        }
        guard ["list", "catalog", "suggest", "send"].contains(op),
              op != "send" || (!smoke && visible && web.window?.isKeyWindow == true),
              let input = try? JSONSerialization.data(withJSONObject: request) else {
            return replyHandler(nil, "请在面板中操作")
        }
        if op == "send" {
            TaskNotifier.shared.onUserActivity(requestPermission: true)
        }
        // 只有实际唤起面板和点击「重试」时的工作区读取可以按需启动服务。
        // 隐藏预加载、只读冒烟检查、补全和发送均不能触发启动，更不自动重发消息。
        let ensureLocal = op == "list" && visible && !smoke
        let timeout: Double = ensureLocal ? 45 : (op == "send" ? 65 : 20)
        queue.addOperation {
            let result = LocalBridge.run(input, timeout: timeout, ensureLocal: ensureLocal)
            DispatchQueue.main.async {
                if op == "list", result["ok"] as? Bool == true {
                    TaskNotifier.shared.onUserActivity(requestPermission: false)
                }
                replyHandler(result, nil)
            }
        }
    }

    /// 仅 --smoke：验证真实面板、输入焦点、只读目录和隐藏；不发送消息，不打印工作区名称。
    private func verifyPanel() {
        let check = """
        document.hasFocus() && document.activeElement?.id === 'prompt'
        && document.body.dataset.ready === 'yes' && typeof crypto.randomUUID === 'function'
        """
        web.evaluateJavaScript(check) { [weak self] result, error in
            guard let self else { return }
            if error != nil { fputs("WebKit script error\n", stderr); exit(1) }
            if result as? Bool == true && self.web.window?.isKeyWindow == true && self.web.window?.isVisible == true {
                self.launcher?.dismiss()
                guard self.web.window?.isVisible == false else { exit(1) }
                print("PASS: NSPanel show, WebKit focus, local workspaces + models, NSPanel hide; send disabled")
                exit(0)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.verifyPanel() }
        }
    }
}
