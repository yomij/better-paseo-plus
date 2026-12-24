import AppKit
import Foundation

/// 运行时动态定位可用于执行 bridge.cjs 的 Node 运行时，不再把编译机上的 Node 路径写死进 Info.plist。
/// 优先使用本机 Paseo.app 自带的 Electron Node 运行时（零外部依赖、天然匹配系统架构），
/// 若未来 Paseo 调整目录结构，则回退到本机常见标准 Node 安装路径。
enum NodeRuntime {
    struct Resolved: Equatable {
        let executablePath: String
        let extraEnv: [String: String]
    }

    private static let desktopBundleId = "sh.paseo.desktop"
    private static let helperRelPaths = [
        "Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
        "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
    ]

    /// 解析本机可用的 Node 运行时；支持通过参数注入用于单元测试。
    static func resolve(
        home: String = NSHomeDirectory(),
        paseoAppPaths: [String]? = nil,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
        listDir: (String) -> [String] = { (try? FileManager.default.contentsOfDirectory(atPath: $0)) ?? [] }
    ) -> Resolved? {
        let appPaths = paseoAppPaths ?? defaultPaseoAppPaths(home: home)
        for appPath in appPaths {
            for rel in helperRelPaths {
                let candidate = (appPath as NSString).appendingPathComponent(rel)
                if isExecutable(candidate) {
                    return Resolved(executablePath: candidate, extraEnv: ["ELECTRON_RUN_AS_NODE": "1"])
                }
            }
        }

        let staticCandidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            (home as NSString).appendingPathComponent(".volta/bin/node"),
            (home as NSString).appendingPathComponent(".fnm/current/bin/node"),
            (home as NSString).appendingPathComponent(".asdf/shims/node"),
        ]
        for candidate in staticCandidates where isExecutable(candidate) {
            return Resolved(executablePath: candidate, extraEnv: [:])
        }

        let nvmRoot = (home as NSString).appendingPathComponent(".nvm/versions/node")
        for version in sortedSemverDescending(listDir(nvmRoot)) {
            let candidate = ((nvmRoot as NSString).appendingPathComponent(version) as NSString)
                .appendingPathComponent("bin/node")
            if isExecutable(candidate) {
                return Resolved(executablePath: candidate, extraEnv: [:])
            }
        }
        return nil
    }

    static func sortedSemverDescending(_ names: [String]) -> [String] {
        names.compactMap { name -> (String, [Int])? in
            let trimmed = name.hasPrefix("v") ? String(name.dropFirst()) : name
            let parts = trimmed.split(separator: ".").map { Int($0) }
            guard !parts.isEmpty, parts.allSatisfy({ $0 != nil }) else { return nil }
            return (name, parts.compactMap { $0 })
        }
        .sorted { lhs, rhs in
            let count = max(lhs.1.count, rhs.1.count)
            for i in 0..<count {
                let a = i < lhs.1.count ? lhs.1[i] : 0
                let b = i < rhs.1.count ? rhs.1[i] : 0
                if a != b { return a > b }
            }
            return lhs.0 > rhs.0
        }
        .map(\.0)
    }

    private static func defaultPaseoAppPaths(home: String) -> [String] {
        var paths = [
            "/Applications/Paseo.app",
            (home as NSString).appendingPathComponent("Applications/Paseo.app"),
        ]
        if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: desktopBundleId),
           !paths.contains(appURL.path) {
            paths.append(appURL.path)
        }
        return paths
    }

    /// 构造启动 bridge.cjs 所需的干净进程对象，只透传最小必要环境变量。
    static func makeBridgeProcess(arguments: [String]) -> Process? {
        guard let runtime = resolve(),
              let script = Bundle.main.url(forResource: "bridge", withExtension: "cjs") else {
            return nil
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: runtime.executablePath)
        process.arguments = [script.path] + arguments
        process.currentDirectoryURL = script.deletingLastPathComponent()
        var env = ProcessInfo.processInfo.environment.filter { ["HOME", "USER", "TMPDIR", "LANG"].contains($0.key) }
        var pathParts = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        if runtime.extraEnv["ELECTRON_RUN_AS_NODE"] == nil {
            pathParts.insert(URL(fileURLWithPath: runtime.executablePath).deletingLastPathComponent().path, at: 0)
        }
        env["PATH"] = pathParts.joined(separator: ":")
        for (key, value) in runtime.extraEnv { env[key] = value }
        process.environment = env
        return process
    }
}
