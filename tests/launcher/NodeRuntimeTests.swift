import Foundation

@main
enum NodeRuntimeTests {
    static func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() {
            fputs("FAIL: \(message)\n", stderr)
            exit(1)
        }
    }

    static func main() {
        // 1. 优先使用 Paseo.app 自带 Node 运行时，并注入 ELECTRON_RUN_AS_NODE=1
        do {
            let pluginHelper = "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)"
            let resolved = NodeRuntime.resolve(
                home: "/Users/example",
                paseoAppPaths: ["/Applications/Paseo.app"],
                isExecutable: { $0 == pluginHelper || $0 == "/opt/homebrew/bin/node" },
                listDir: { _ in [] }
            )
            expect(resolved?.executablePath == pluginHelper, "should prefer Paseo Helper (Plugin)")
            expect(resolved?.extraEnv == ["ELECTRON_RUN_AS_NODE": "1"], "should enable ELECTRON_RUN_AS_NODE for Paseo Helper")
        }

        // 2. 支持用户目录 ~/Applications/Paseo.app
        do {
            let userHelper = "/Users/example/Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper"
            let resolved = NodeRuntime.resolve(
                home: "/Users/example",
                paseoAppPaths: ["/Applications/Paseo.app", "/Users/example/Applications/Paseo.app"],
                isExecutable: { $0 == userHelper },
                listDir: { _ in [] }
            )
            expect(resolved?.executablePath == userHelper, "should fall back to user Applications Paseo Helper")
            expect(resolved?.extraEnv == ["ELECTRON_RUN_AS_NODE": "1"], "should set ELECTRON_RUN_AS_NODE")
        }

        // 3. Paseo Helper 不存在时回退标准路径（Homebrew 等），不注入 ELECTRON_RUN_AS_NODE
        do {
            let resolved = NodeRuntime.resolve(
                home: "/Users/example",
                paseoAppPaths: ["/Applications/Paseo.app"],
                isExecutable: { $0 == "/opt/homebrew/bin/node" },
                listDir: { _ in [] }
            )
            expect(resolved?.executablePath == "/opt/homebrew/bin/node", "should fall back to Homebrew node")
            expect(resolved?.extraEnv.isEmpty == true, "should not set ELECTRON_RUN_AS_NODE for standard node")
        }

        // 4. 回退 nvm 时按语义版本降序选择最高版本（v26.13.1 > v20.18.1 > v9.9.0），忽略无效目录
        do {
            let expected = "/Users/example/.nvm/versions/node/v26.13.1/bin/node"
            let resolved = NodeRuntime.resolve(
                home: "/Users/example",
                paseoAppPaths: [],
                isExecutable: { path in
                    path == expected || path == "/Users/example/.nvm/versions/node/v20.18.1/bin/node"
                },
                listDir: { _ in ["v9.9.0", "notes", "v20.18.1", "v26.13.1", "v28.0.0"] }
            )
            expect(resolved?.executablePath == expected, "should pick highest executable nvm semver")
            expect(resolved?.extraEnv.isEmpty == true, "nvm node should not set ELECTRON_RUN_AS_NODE")
        }

        // 5. 全部不可用时返回 nil
        do {
            let resolved = NodeRuntime.resolve(
                home: "/Users/example",
                paseoAppPaths: ["/Applications/Paseo.app"],
                isExecutable: { _ in false },
                listDir: { _ in [] }
            )
            expect(resolved == nil, "should return nil when no runtime exists")
        }

        print("PASS: NodeRuntime — Paseo embedded runtime, Homebrew/user fallback and nvm semver ordering")
    }
}
