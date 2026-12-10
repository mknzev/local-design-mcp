import SwiftUI
import AppKit
import Security

@MainActor
final class Desktop: ObservableObject {
    enum Mode: String, CaseIterable, Identifiable {
        case local, cloud
        var id: Self { self }
        var title: String { self == .local ? "Локальный" : "Cloud · OpenAI Tunnel" }
    }

    @Published var mode: Mode = .local {
        didSet { UserDefaults.standard.set(mode.rawValue, forKey: "mcpMode") }
    }
    @Published var tunnelID = "" {
        didSet { UserDefaults.standard.set(tunnelID, forKey: "tunnelID") }
    }
    @Published private(set) var tunnelBinary = UserDefaults.standard.string(forKey: "tunnelBinary") ?? ""
    @Published var tunnelToken = ""
    @Published var token = ""
    @Published var status = "Сервер остановлен"
    @Published var diagnostics = ""
    @Published var running = false

    private let resources = Bundle.main.resourceURL!
    private let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Figma MCP Desktop", isDirectory: true)
    private let service = "Figma MCP Desktop"
    private var process: Process?
    private var tunnel: Process?
    private var stopping = false
    private var tunnelFailed = false
    private var stdin: Pipe?
    private var secrets: [String] = []
    private var installedPlugin: URL { base.appendingPathComponent("Plugin") }
    private var serverBundle: URL { resources.appendingPathComponent("server") }
    private var node: URL { resources.appendingPathComponent("node") }
    private var httpKey: URL { base.appendingPathComponent("mcp-key") }

    private func tokenQuery(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    init() {
        mode = Mode(rawValue: UserDefaults.standard.string(forKey: "mcpMode") ?? "") ?? .local
        tunnelID = UserDefaults.standard.string(forKey: "tunnelID") ?? ""
        token = loadToken(NSUserName())
        tunnelToken = loadToken("OpenAI Secure MCP Tunnel")
    }

    private func loadToken(_ account: String) -> String {
        var query = tokenQuery(account)
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data {
            return String(decoding: data, as: UTF8.self)
        }
        return ""
    }

    func saveToken() { save(token, account: NSUserName()) }
    func saveTunnelToken() { save(tunnelToken, account: "OpenAI Secure MCP Tunnel") }

    private func save(_ token: String, account: String) {
        let query = tokenQuery(account)
        let value = Data(token.trimmingCharacters(in: .whitespacesAndNewlines).utf8)
        let code: OSStatus
        if value.isEmpty {
            code = SecItemDelete(query as CFDictionary)
        } else {
            let attributes = [kSecValueData as String: value]
            let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            code = updated == errSecItemNotFound
                ? SecItemAdd(query.merging(attributes) { old, _ in old } as CFDictionary, nil)
                : updated
        }
        append(code == errSecSuccess || (value.isEmpty && code == errSecItemNotFound)
            ? "Настройки токена сохранены. Перезапусти сервер, чтобы применить их."
            : "Ошибка Keychain: \(code)")
    }

    private func privateDirectory(_ directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
    }

    private func key(at url: URL) throws -> String {
        if FileManager.default.fileExists(atPath: url.path) {
            let existing = try String(contentsOf: url, encoding: .utf8)
            guard existing.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
                throw NSError(domain: service, code: 1, userInfo: [NSLocalizedDescriptionKey: "Повреждён локальный ключ."])
            }
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        let code = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        guard code == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(code)) }
        let value = bytes.map { String(format: "%02x", $0) }.joined()
        try writePrivate(Data(value.utf8), to: url)
        return value
    }

    private func writePrivate(_ data: Data, to url: URL) throws {
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    private func preparePlugin() throws -> String {
        try privateDirectory(base)
        try privateDirectory(installedPlugin)
        let pairing = try key(at: base.appendingPathComponent("figma-key"))
        let source = serverBundle.appendingPathComponent("figma-desktop-bridge")
        for file in ["manifest.json", "code.js", "ui.html", "icon.png"] {
            var data = try Data(contentsOf: source.appendingPathComponent(file))
            if file == "ui.html" {
                let html = String(decoding: data, as: UTF8.self)
                data = Data(html.replacingOccurrences(of: "__FIGMA_DESKTOP_INSTALL_KEY__", with: pairing).utf8)
            }
            if file == "manifest.json" {
                let manifest = String(decoding: data, as: UTF8.self)
                data = Data(manifest
                    .replacingOccurrences(of: "Figma Desktop Bridge (Local Pairing)", with: "Figma MCP Desktop")
                    .replacingOccurrences(of: "figma-desktop-bridge-local-pairing", with: "figma-mcp-desktop-managed").utf8)
            }
            try writePrivate(data, to: installedPlugin.appendingPathComponent(file))
        }
        return pairing
    }

    func showManifest() {
        do {
            _ = try preparePlugin()
            let manifest = installedPlugin.appendingPathComponent("manifest.json")
            NSWorkspace.shared.activateFileViewerSelecting([manifest])
        } catch { append(error.localizedDescription) }
    }

    private var clientCommand: [String] {
        [node.path, serverBundle.appendingPathComponent("codex-client.mjs").path, httpKey.path]
    }

    // A quarantined app runs from a random read-only copy under AppTranslocation that
    // disappears on relaunch, so client configs pointing there break silently.
    private func requireStableLocation() throws {
        guard Bundle.main.bundlePath.contains("/AppTranslocation/") else { return }
        throw failure("Приложение запущено из временной копии macOS (App Translocation), путь к нему изменится после перезапуска. "
            + "Перемести приложение в /Applications через Finder или выполни "
            + "xattr -dr com.apple.quarantine \"/Applications/Figma MCP Desktop.app\", затем открой его снова.")
    }

    private let claudeBundleID = "com.anthropic.claudefordesktop"

    // Claude Desktop keeps claude_desktop_config.json in memory and rewrites it whenever
    // its own preferences change, dropping entries written while it runs. It also reads
    // mcpServers only at launch. So: quit Claude, write, verify, relaunch.
    func configureClaude() {
        let config = base.deletingLastPathComponent()
            .appendingPathComponent("Claude/claude_desktop_config.json")
        let entry: [String: Any] = ["command": clientCommand[0], "args": Array(clientCommand.dropFirst())]
        do { try requireStableLocation() } catch { append(error.localizedDescription); return }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: claudeBundleID)
        guard !running.isEmpty else {
            if configureJSON(config, section: "mcpServers", entry: entry, client: "Claude Desktop") {
                append("Запусти Claude Desktop — сервер figma-desktop-local появится в списке коннекторов.")
            }
            return
        }
        let alert = NSAlert()
        alert.messageText = "Перезапустить Claude Desktop?"
        alert.informativeText = "Пока Claude Desktop открыт, он перезаписывает свой конфиг и не увидит новый сервер. "
            + "Приложение будет закрыто, конфиг обновлён, затем Claude откроется снова. "
            + "Активные сессии Claude (включая Claude Code во вкладке Code) прервутся."
        alert.addButton(withTitle: "Перезапустить и добавить")
        alert.addButton(withTitle: "Отмена")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let appURL = running.first?.bundleURL
        running.forEach { $0.terminate() }
        append("Жду закрытия Claude Desktop…")
        Task { @MainActor in
            for _ in 0..<60 where running.contains(where: { !$0.isTerminated }) {
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            guard running.allSatisfy(\.isTerminated) else {
                append("Claude Desktop не закрылся за 15 секунд. Закрой его вручную (⌘Q) и нажми кнопку ещё раз.")
                return
            }
            guard configureJSON(config, section: "mcpServers", entry: entry, client: "Claude Desktop") else { return }
            let target = appURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: claudeBundleID)
            do {
                guard let target else { throw failure("Claude.app не найден.") }
                _ = try await NSWorkspace.shared.openApplication(at: target, configuration: NSWorkspace.OpenConfiguration())
            } catch {
                append("Конфиг обновлён, но Claude Desktop не запустился: \(error.localizedDescription). Открой его вручную.")
            }
        }
    }

    func configureOpenCode() {
        let xdg = ProcessInfo.processInfo.environment["XDG_CONFIG_HOME"]
        let directory = xdg.flatMap { $0.hasPrefix("/") ? URL(fileURLWithPath: $0) : nil }
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config")
        configureJSON(directory.appendingPathComponent("opencode/opencode.json"), section: "mcp",
            entry: ["type": "local", "command": clientCommand, "enabled": true], client: "OpenCode")
    }

    @discardableResult
    private func configureJSON(_ file: URL, section: String, entry: [String: Any], client: String) -> Bool {
        do {
            try requireStableLocation()
            try privateDirectory(base)
            _ = try key(at: httpKey)
            try privateDirectory(file.deletingLastPathComponent())
            var root: [String: Any] = [:]
            if FileManager.default.fileExists(atPath: file.path) {
                guard let object = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] else {
                    throw failure("Ожидался JSON-объект в \(file.lastPathComponent).")
                }
                root = object
            }
            guard root[section] == nil || root[section] is [String: Any] else {
                throw failure("Некорректная секция \(section) в \(file.lastPathComponent).")
            }
            var servers = root[section] as? [String: Any] ?? [:]
            servers["figma-desktop-local"] = entry
            root[section] = servers
            let data = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            try writePrivate(data + Data([10]), to: file)
            let written = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any]
            guard (written?[section] as? [String: Any])?["figma-desktop-local"] != nil else {
                throw failure("Запись не сохранилась в \(file.path).")
            }
            append("Сервер добавлен в \(client): \(file.path)")
            return true
        } catch {
            append("Не удалось добавить сервер в \(client). \(error.localizedDescription)")
            return false
        }
    }

    func selectTunnelClient() {
        let panel = NSOpenPanel()
        panel.message = "Выбери установленный исполняемый файл tunnel-client."
        if panel.runModal() == .OK, let url = panel.url {
            tunnelBinary = url.path
            UserDefaults.standard.set(tunnelBinary, forKey: "tunnelBinary")
        }
    }

    func copyTunnelID() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(tunnelID.trimmingCharacters(in: .whitespacesAndNewlines), forType: .string)
    }

    private func failure(_ message: String) -> NSError {
        NSError(domain: service, code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    func configureCodex() {
        let paths = [
            "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
            "/Applications/Codex.app/Contents/Resources/codex",
            "/opt/homebrew/bin/codex", "/usr/local/bin/codex"
        ]
        guard let codex = paths.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            append("Codex не найден. Установи ChatGPT Desktop или Codex CLI.")
            return
        }
        do {
            try requireStableLocation()
            try privateDirectory(base)
            _ = try key(at: httpKey)
            let command = Process()
            command.executableURL = URL(fileURLWithPath: codex)
            command.arguments = ["mcp", "add", "figma-desktop-local", "--"] + clientCommand
            let pipe = Pipe()
            command.standardOutput = pipe
            command.standardError = pipe
            command.terminationHandler = { [weak self] finished in
                let log = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                let ok = finished.terminationStatus == 0
                Task { @MainActor in
                    self?.append(log)
                    if ok { self?.append("Сервер добавлен в Codex. Открой новый чат Codex.") }
                }
            }
            try command.run()
        } catch { append(error.localizedDescription) }
    }

    private func makeTunnel() throws -> Process {
        let id = tunnelID.trimmingCharacters(in: .whitespacesAndNewlines)
        let apiKey = tunnelToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard id.range(of: #"^tunnel_(?:[a-z0-9]{4})?[_]?[a-z0-9]{32}$"#, options: .regularExpression) != nil,
              !apiKey.isEmpty else {
            throw failure("Укажи Tunnel ID и runtime API key.")
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let candidates = [tunnelBinary, "/opt/homebrew/bin/tunnel-client", "/usr/local/bin/tunnel-client",
                          home.appendingPathComponent(".local/bin/tunnel-client").path]
        guard let binary = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw failure("Установи tunnel-client: brew install openai/tools/tunnel-client")
        }
        let command = clientCommand.map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
            .joined(separator: " ")
        let child = Process()
        child.executableURL = URL(fileURLWithPath: binary)
        child.currentDirectoryURL = resources
        child.standardInput = FileHandle.nullDevice
        child.arguments = ["run", "--control-plane.tunnel-id", id, "--mcp.command", command,
            "--health.listen-addr", "127.0.0.1:0"]
        child.environment = ["PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
                             "CONTROL_PLANE_API_KEY": apiKey]
        return child
    }

    private func attachLogs(_ child: Process, label: String, onText: @escaping @MainActor (String) -> Void = { _ in }) {
        let logs = Pipe()
        child.standardOutput = logs
        child.standardError = logs
        logs.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            let text = String(decoding: data, as: UTF8.self)
            Task { @MainActor in
                guard self != nil else { return }
                self?.append(label + text)
                onText(text)
            }
        }
    }

    func start() {
        guard process == nil && tunnel == nil else { return }
        stopping = false
        tunnelFailed = false
        do {
            let cloud = mode == .cloud ? try makeTunnel() : nil
            let pairing = try preparePlugin()
            let bearer = try key(at: httpKey)
            let figmaToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
            secrets = [pairing, bearer, figmaToken, tunnelToken.trimmingCharacters(in: .whitespacesAndNewlines)]
                .filter { !$0.isEmpty }
            let child = Process()
            child.executableURL = node
            child.arguments = [serverBundle.appendingPathComponent("dist/local.js").path, "--desktop-managed"]
            child.environment = [
                "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                "FIGMA_DESKTOP_PAIRING_KEY": pairing,
                "FIGMA_DESKTOP_MANIFEST": installedPlugin.appendingPathComponent("manifest.json").path,
                "FIGMA_MCP_HTTP_PORT": "9300",
                // codex-client.mjs serves a fixed catalog and opens a session per call,
                // so toolsets enabled mid-chat would not stick: list every tool.
                "FIGMA_TOOLSETS": "all",
                "FIGMA_MCP_HTTP_TOKEN": bearer,
                "FIGMA_ACCESS_TOKEN": figmaToken
            ]
            let input = Pipe()
            child.standardInput = input
            attachLogs(child, label: "") { [weak self] text in
                guard let self, !self.stopping, text.contains("MCP over HTTP:") else { return }
                self.status = cloud == nil ? "Локальный MCP готов" : "MCP готов. Запускаю OpenAI Tunnel…"
                if let cloud { self.startTunnel(cloud) }
            }
            child.terminationHandler = { [weak self] finished in
                let ok = finished.terminationStatus == 0
                Task { @MainActor in
                    guard let self else { return }
                    self.process = nil
                    self.stdin = nil
                    if self.tunnel?.isRunning == true { self.tunnel?.terminate() }
                    self.running = self.tunnel != nil
                    self.status = self.tunnelFailed ? "OpenAI Tunnel остановился. См. диагностику."
                        : ok ? "Сервер остановлен" : "Сервер завершился с ошибкой. См. диагностику."
                }
            }
            try child.run()
            process = child
            stdin = input
            running = true
            status = "Запускаю сервер…"
        } catch {
            status = "Запуск не удался"
            append(error.localizedDescription)
        }
    }

    private func startTunnel(_ child: Process) {
        guard tunnel == nil else { return }
        attachLogs(child, label: "[Tunnel] ")
        child.terminationHandler = { [weak self] finished in
            let code = finished.terminationStatus
            Task { @MainActor in
                guard let self else { return }
                self.tunnel = nil
                self.running = self.process != nil
                if !self.stopping, self.process != nil {
                    self.tunnelFailed = true
                    self.append("tunnel-client завершился, код \(code).")
                    self.stop()
                }
            }
        }
        do {
            try child.run()
            tunnel = child
            status = "Cloud запущен. Проверь соединение в ChatGPT."
        } catch {
            tunnelFailed = true
            append(error.localizedDescription)
            stop()
        }
    }

    func stop() {
        guard !stopping else { return }
        stopping = true
        if tunnel?.isRunning == true { tunnel?.terminate() }
        stdin?.fileHandleForWriting.closeFile()
        status = "Останавливаю сервер…"
    }

    private func append(_ text: String) {
        let safe = secrets.reduce(text) { $0.replacingOccurrences(of: $1, with: "[скрыто]") }
        diagnostics = String((diagnostics + safe + "\n").suffix(40_000))
    }
}

@main
struct FigmaDesktop: App {
    @StateObject private var desktop = Desktop()

    var body: some Scene {
        WindowGroup {
            TabView {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        Text(desktop.status).font(.headline)
                        Picker("Режим MCP", selection: $desktop.mode) {
                            ForEach(Desktop.Mode.allCases) { Text($0.title).tag($0) }
                        }.pickerStyle(.segmented).disabled(desktop.running)
                        if desktop.mode == .cloud {
                            TextField("Tunnel ID", text: $desktop.tunnelID).disabled(desktop.running)
                            SecureField("Runtime API key", text: $desktop.tunnelToken).disabled(desktop.running)
                            HStack {
                                Button("Сохранить ключ в Keychain", action: desktop.saveTunnelToken)
                                Button("Скопировать Tunnel ID", action: desktop.copyTunnelID)
                                    .disabled(desktop.tunnelID.isEmpty)
                            }
                            HStack {
                                Button("Выбрать tunnel-client…", action: desktop.selectTunnelClient).disabled(desktop.running)
                                Link("Настройки OpenAI Tunnel", destination: URL(string: "https://platform.openai.com/settings/organization/tunnels")!)
                                Link("Добавить в ChatGPT", destination: URL(string: "https://chatgpt.com/#settings/Connectors")!)
                            }
                            Text("Cloud даёт полный доступ к инструментам Figma, включая запись. Доступ к коннектору управляется в ChatGPT.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        HStack {
                            Button("Запустить", action: desktop.start).disabled(desktop.running)
                            Button("Остановить", action: desktop.stop).disabled(!desktop.running)
                        }
                        Divider()
                        SecureField("Токен Figma (необязательно)", text: $desktop.token)
                        Button("Сохранить токен в Keychain", action: desktop.saveToken)
                        Divider()
                        Button("Показать манифест плагина", action: desktop.showManifest)
                        Text("В Figma Desktop импортируй манифест через Plugins → Development. В каждом нужном файле открой Figma MCP Desktop и нажми Connect.")
                        Divider()
                        Text("Подключение локальных клиентов")
                        HStack {
                            Button("Добавить в Codex", action: desktop.configureCodex)
                            Button("Добавить в Claude Desktop", action: desktop.configureClaude)
                            Button("Добавить в OpenCode", action: desktop.configureOpenCode)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding()
                }.tabItem { Text("Настройки") }
                ScrollView {
                    Text(desktop.diagnostics.isEmpty ? "Журнал пока пуст." : desktop.diagnostics)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.padding().tabItem { Text("Диагностика") }
            }
            .frame(minWidth: 620, minHeight: 540)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                desktop.stop()
            }
        }
    }
}
