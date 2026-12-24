import AppKit

/// 使用非激活面板：临时接收键盘焦点，但不把原应用的主窗口或整个 Paseo 拉到前台。
/// orderOut 交还焦点，不主动 activate 上一个应用，以免用户点击其他窗口时抢回焦点。
@MainActor private final class ComposerPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    // 菜单栏工具没有普通应用的「编辑」主菜单。只在面板内把标准编辑命令交给
    // 当前第一响应者（通常是 WKWebView）；不读取字符或剪贴板内容。
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .option, .shift, .control])
        if isKeyWindow && (flags == .command || flags == [.command, .shift]) {
            let action: Selector?
            switch event.keyCode {
            case 0 where flags == .command: action = #selector(NSText.selectAll(_:))
            case 6: action = flags.contains(.shift) ? Selector(("redo:")) : Selector(("undo:"))
            case 7 where flags == .command: action = #selector(NSText.cut(_:))
            case 8 where flags == .command: action = #selector(NSText.copy(_:))
            case 9 where flags == .command: action = #selector(NSText.paste(_:))
            default: action = nil
            }
            if let action, firstResponder?.tryToPerform(action, with: self) == true { return true }
        }
        return super.performKeyEquivalent(with: event)
    }

    // 补全列表、输入法等优先处理 Esc；仅在取消事件向上传递到面板时兜底。
    override func cancelOperation(_ sender: Any?) {
        orderOut(sender)
    }
}

@MainActor final class LauncherDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuDelegate {
    private static let panelWidth: CGFloat = 656
    private static let panelHeight: CGFloat = 304

    private let panel: ComposerPanel
    private let content: NSView
    private let smoke: Bool
    private let onShow: () -> Void
    private let onHide: () -> Void
    private var menuItem: NSStatusItem?
    private var localMonitor: Any?
    private var globalMonitor: Any?
    private var gesture = OptionGesture()
    private var shown = false
    private var shortcutEnabled = true
    private var pendingReopen: DispatchWorkItem?
    private var suppressReopenUntil: Date = .distantPast

    init(content: NSView, smoke: Bool, onShow: @escaping () -> Void, onHide: @escaping () -> Void) {
        self.content = content
        self.smoke = smoke
        self.onShow = onShow
        self.onHide = onHide
        let rect = NSRect(x: 0, y: 0, width: Self.panelWidth, height: Self.panelHeight)
        self.panel = ComposerPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false
        )
        super.init()
        panel.title = "Better Paseo Plus · 快速对话"
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.contentView = Self.makeGlassHost(around: content, frame: rect)
    }

    /// 按系统版本挂载 Apple 原生毛玻璃容器：macOS 26+ 使用 Liquid Glass（NSGlassEffectView），
    /// 旧版 macOS 13+ 回退到原生 NSVisualEffectView 磨砂材质。
    private static func makeGlassHost(around content: NSView, frame: NSRect) -> NSView {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: frame)
            // 使用通透度更高的 .clear 液态玻璃材质，由网页层补极轻的阅读托底，保留清晰透景感。
            glass.style = .clear
            glass.cornerRadius = 22
            content.frame = glass.bounds
            content.autoresizingMask = [.width, .height]
            content.wantsLayer = true
            content.layer?.cornerRadius = 22
            content.layer?.cornerCurve = .continuous
            content.layer?.masksToBounds = true
            glass.contentView = content
            return glass
        }
        #endif
        let vibrancy = NSVisualEffectView(frame: frame)
        vibrancy.material = .hudWindow
        vibrancy.blendingMode = .behindWindow
        vibrancy.state = .active
        vibrancy.wantsLayer = true
        vibrancy.layer?.cornerRadius = 20
        vibrancy.layer?.cornerCurve = .continuous
        vibrancy.layer?.masksToBounds = true
        content.translatesAutoresizingMaskIntoConstraints = false
        vibrancy.addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: vibrancy.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: vibrancy.trailingAnchor),
            content.topAnchor.constraint(equalTo: vibrancy.topAnchor),
            content.bottomAnchor.constraint(equalTo: vibrancy.bottomAnchor),
        ])
        return vibrancy
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let label = "Better Paseo Plus · 双击 Option"
        item.button?.toolTip = label
        if let icon = NSImage(systemSymbolName: "bubble.left.and.text.bubble.right", accessibilityDescription: label) {
            icon.isTemplate = true
            item.button?.image = icon
        } else {
            item.button?.title = "⌥"
        }
        let menu = NSMenu()
        menu.delegate = self
        func add(_ title: String, _ action: Selector) -> NSMenuItem {
            let entry = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            entry.target = self
            return entry
        }
        _ = add("新建 Paseo 对话", #selector(present))
        _ = add("打开 Paseo", #selector(openPaseo))
        menu.addItem(.separator())
        add("双击 Option 唤起", #selector(toggleShortcut(_:))).state = .on
        TaskNotifier.shared.attach(to: menu)
        LoginItem.shared.attach(to: menu)
        menu.addItem(.separator())
        _ = add("快捷键无响应？打开「辅助功能」…", #selector(openAccessibility))
        _ = add("退出 Plus Launcher", #selector(quit))
        item.menu = menu
        menuItem = item

        TaskNotifier.shared.onOpenFromNotification = { [weak self] in
            self?.cancelPendingReopenAndDismiss()
        }
        TaskNotifier.shared.configure(smoke: smoke)
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(resetGesture), name: NSWorkspace.didActivateApplicationNotification, object: nil
        )
        startMonitoring()
    }

    func menuWillOpen(_ menu: NSMenu) {
        TaskNotifier.shared.refreshMenuItem()
        LoginItem.shared.refreshMenuItem()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopMonitoring()
        TaskNotifier.shared.stop()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        if let menuItem { NSStatusBar.system.removeStatusItem(menuItem) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // 点击系统通知横幅时，macOS 会先/同时触发 reopen 事件再回调 didReceive。
        // 延迟 160ms 执行并在收到通知点击回调时取消，避免点击通知后误弹出快捷输入框。
        if Date() < suppressReopenUntil { return false }
        pendingReopen?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, Date() >= self.suppressReopenUntil else { return }
            self.pendingReopen = nil
            self.present()
        }
        pendingReopen = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
        return false
    }

    func cancelPendingReopenAndDismiss() {
        suppressReopenUntil = Date().addingTimeInterval(1.5)
        pendingReopen?.cancel()
        pendingReopen = nil
        dismiss()
    }

    @objc func present() {
        gesture.reset()
        let cursor = NSEvent.mouseLocation
        if let frame = (NSScreen.screens.first { $0.frame.contains(cursor) } ?? NSScreen.main)?.visibleFrame {
            let width = min(Self.panelWidth, frame.width - 32)
            let height = min(Self.panelHeight, frame.height - 32)
            panel.setFrame(NSRect(
                x: round(frame.midX - width / 2), y: round(frame.minY + (frame.height - height) * 0.66),
                width: width, height: height
            ), display: true)
        }
        shown = true
        let animate = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        panel.alphaValue = animate ? 0 : 1
        panel.orderFrontRegardless()
        panel.makeKeyAndOrderFront(nil)
        panel.invalidateShadow()
        panel.makeFirstResponder(content)
        if animate {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.12
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().alphaValue = 1
            }
        }
        TaskNotifier.shared.onUserActivity(requestPermission: false)
        onShow()
    }

    func dismiss() {
        guard shown else { return }
        shown = false
        gesture.reset()
        panel.orderOut(nil)
        panel.alphaValue = 1
        onHide()
    }

    func windowDidResignKey(_ notification: Notification) {
        dismiss()
    }

    @objc func openPaseo() {
        dismiss()
        PaseoAppLauncher.open()
    }

    // 登录时不弹授权对话框。用户可手动打开辅助功能设置，或改用菜单栏入口。
    @objc private func openAccessibility() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func resetGesture() { gesture.reset() }

    @objc private func toggleShortcut(_ item: NSMenuItem) {
        shortcutEnabled.toggle()
        item.state = shortcutEnabled ? .on : .off
        if shortcutEnabled { startMonitoring() } else { stopMonitoring() }
    }

    private func stopMonitoring() {
        if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        globalMonitor = nil
        localMonitor = nil
        gesture.reset()
    }

    private func startMonitoring() {
        // 全局监视器不接收发给本应用的事件。开启面板后，本地监视器负责第二次双击收起。
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleModifier(event)
        }
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleModifier(event)
            return event
        }
    }

    private func handleModifier(_ event: NSEvent) {
        // Paseo 看板自带同样的手势，交给插件自己处理，否则一次敲击会打开两个窗口。
        guard shortcutEnabled, shown || NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "sh.paseo.desktop" else {
            gesture.reset()
            return
        }
        let flags = event.modifierFlags
        let side: OptionGesture.Side?
        if NSEvent.pressedMouseButtons != 0 || !flags.intersection([.shift, .command, .control, .function]).isEmpty {
            side = nil
        } else {
            switch event.keyCode {
            case 58: side = .left
            case 61: side = .right
            default: side = nil
            }
        }
        // macOS 将修饰键计为 flagsChanged，不计入 keyDown。这里只比较累计次数，
        // 用于排除 Option + 字母、Option + 点击等组合；不监听或保存其他应用的键盘内容。
        let activity: UInt32 = [CGEventType.keyDown, .keyUp, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
            .reduce(0) { $0 &+ CGEventSource.counterForEventType(.combinedSessionState, eventType: $1) }
        if gesture.update(side: side, down: flags.contains(.option), at: event.timestamp, activity: activity) {
            if shown { dismiss() } else { present() }
        }
    }
}
