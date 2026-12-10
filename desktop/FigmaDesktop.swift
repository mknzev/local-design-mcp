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
        // UI preview for design checks: no Keychain reads, no server, shown as running.
        if ProcessInfo.processInfo.environment["FIGMA_DESKTOP_PREVIEW"] == "1" {
            token = String(repeating: "x", count: 24)
            running = true
            status = "Локальный MCP готов"
            return
        }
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

// MARK: - Look (values from the Figma mock «Figma MCP Desktop · Settings», Test File 102:33)

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255,
                  blue: Double(hex & 255) / 255, opacity: alpha)
    }
    static let windowBg = Color(hex: 0x1E1E20)
    static let cardBg = Color(hex: 0x2A2A2D)
    static let hairline = Color.white.opacity(0.07)
    static let primaryText = Color(hex: 0xF2F2F4)
    static let secondaryText = Color(hex: 0x9A9AA1)
    static let buttonBg = Color(hex: 0x3A3A3E)
    static let accentBlue = Color(hex: 0x0A84FF)
}

struct PillButtonStyle: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .lineLimit(1)
            .foregroundStyle(primary ? Color.white : Color.primaryText)
            .padding(.vertical, 5).padding(.horizontal, 12)
            .frame(minHeight: 26)
            .background(RoundedRectangle(cornerRadius: 6).fill(primary ? Color.accentBlue : Color.buttonBg))
            .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
            .contentShape(Rectangle())
    }
}

struct Card<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.cardBg))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.hairline, lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

struct Section<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased())
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Color.secondaryText)
                .frame(height: 13)
            content
        }
    }
}

struct Segmented<T: Hashable>: View {
    let options: [(T, String)]
    @Binding var selection: T
    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.0) { value, title in
                Button { selection = value } label: {
                    Text(title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(selection == value ? Color.primaryText : Color.secondaryText)
                        .frame(maxWidth: .infinity, minHeight: 26)
                        .background(RoundedRectangle(cornerRadius: 6)
                            .fill(selection == value ? Color.white.opacity(0.14) : .clear))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.06)))
    }
}

struct TabPicker: View {
    @Binding var tab: Int
    var body: some View {
        HStack(spacing: 2) {
            ForEach([(0, "Настройки"), (1, "Журнал")], id: \.0) { value, title in
                Button { tab = value } label: {
                    Text(title)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tab == value ? Color.primaryText : Color.secondaryText)
                        .padding(.vertical, 3).padding(.horizontal, 12)
                        .background(RoundedRectangle(cornerRadius: 5).fill(tab == value ? Color.white.opacity(0.14) : .clear))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 7).fill(Color.white.opacity(0.06)))
    }
}

struct Row<Trailing: View>: View {
    var title: String? = nil
    var subtitle: String
    var icon: (String, Color)? = nil
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack(spacing: 12) {
            if let icon {
                Text(icon.0)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(icon.1)
                    .frame(width: 28, height: 28)
                    .background(RoundedRectangle(cornerRadius: 7).fill(icon.1.opacity(0.18)))
            }
            VStack(alignment: .leading, spacing: 2) {
                if let title {
                    Text(title).font(.system(size: 13, weight: .medium)).foregroundStyle(Color.primaryText)
                }
                Text(subtitle)
                    .font(.system(size: title == nil ? 12 : 11))
                    .lineHeight(title == nil ? 16 : 14, size: title == nil ? 12 : 11)
                    .foregroundStyle(Color.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(.vertical, 12).padding(.horizontal, 16)
    }
}

extension View {
    /// Line height in points, as in the Figma mock (SwiftUI on macOS 14 has no lineHeight modifier).
    func lineHeight(_ height: CGFloat, size: CGFloat) -> some View {
        let natural = NSLayoutManager().defaultLineHeight(for: NSFont.systemFont(ofSize: size))
        let spacing = max(0, height - natural)
        return lineSpacing(spacing).padding(.vertical, spacing / 2)
    }

    @ViewBuilder func hideWindowTitle() -> some View {
        if #available(macOS 15.0, *) { toolbar(removing: .title) } else { self }
    }
}

struct Hairline: View {
    var body: some View { Rectangle().fill(Color.hairline).frame(height: 1) }
}

struct SettingsView: View {
    @ObservedObject var desktop: Desktop

    private var ready: Bool { desktop.running && (desktop.status.contains("готов") || desktop.status.contains("запущен")) }
    private var dotColor: Color {
        ready ? Color(hex: 0x32D74B) : desktop.running ? Color(hex: 0xFF9F0A) : Color(hex: 0x8E8E93)
    }
    private var headline: String { ready && desktop.mode == .local ? "MCP работает" : desktop.status }
    private var detail: String {
        if !desktop.running { return "Запусти сервер, и клиенты увидят открытые файлы Figma" }
        return desktop.mode == .local ? "localhost:9300 · плагины в Figma подключаются сами"
            : "Cloud · OpenAI Tunnel · доступ управляется в ChatGPT"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Card {
                HStack(spacing: 14) {
                    Image(nsImage: NSApp.applicationIconImage)
                        .resizable().interpolation(.high)
                        .frame(width: 44, height: 44)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 8) {
                            Circle().fill(dotColor).frame(width: 8, height: 8)
                            Text(headline).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.primaryText)
                        }
                        Text(detail).font(.system(size: 12)).foregroundStyle(Color.secondaryText)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if desktop.running {
                        Button("Остановить", action: desktop.stop).buttonStyle(PillButtonStyle())
                    } else {
                        Button("Запустить", action: desktop.start).buttonStyle(PillButtonStyle(primary: true))
                    }
                }
                .padding(16)
            }

            Section(title: "Режим") {
                Segmented(options: Desktop.Mode.allCases.map { ($0, $0.title) }, selection: $desktop.mode)
                    .allowsHitTesting(!desktop.running)
                if desktop.mode == .cloud { cloud }
            }

            Section(title: "Подключить клиент") {
                Card {
                    Row(title: "Claude Desktop", subtitle: "Перезапустит Claude, чтобы он увидел сервер",
                        icon: ("C", Color(hex: 0xD97757))) {
                        Button("Добавить", action: desktop.configureClaude).buttonStyle(PillButtonStyle())
                    }
                    Hairline()
                    Row(title: "Codex", subtitle: "codex mcp add figma-desktop-local", icon: ("◎", .white)) {
                        Button("Добавить", action: desktop.configureCodex).buttonStyle(PillButtonStyle())
                    }
                    Hairline()
                    Row(title: "OpenCode", subtitle: "~/.config/opencode/opencode.json", icon: ("O", Color(hex: 0x8E8E93))) {
                        Button("Добавить", action: desktop.configureOpenCode).buttonStyle(PillButtonStyle())
                    }
                }
            }

            Section(title: "Плагин Figma") {
                Card {
                    Row(subtitle: "Один раз импортируй манифест: Plugins → Development → Import plugin from manifest.") {
                        Button("Показать манифест", action: desktop.showManifest).buttonStyle(PillButtonStyle())
                    }
                }
            }

            Section(title: "Токен Figma · необязательно") {
                Card {
                    HStack(spacing: 12) {
                        Field(placeholder: "figd_…", text: $desktop.token, secure: true)
                        Button("Сохранить", action: desktop.saveToken).buttonStyle(PillButtonStyle())
                    }
                    .frame(minHeight: 30)
                    .padding(.vertical, 12).padding(.horizontal, 16)
                }
                Text("Нужен только для REST: комментарии, версии, библиотеки. Хранится в Keychain.")
                    .font(.system(size: 11)).foregroundStyle(Color.secondaryText)
            }
        }
        .padding(EdgeInsets(top: 4, leading: 20, bottom: 24, trailing: 20))
    }

    private var cloud: some View {
        Card {
            VStack(alignment: .leading, spacing: 10) {
                Field(placeholder: "Tunnel ID", text: $desktop.tunnelID).disabled(desktop.running)
                Field(placeholder: "Runtime API key", text: $desktop.tunnelToken, secure: true).disabled(desktop.running)
                HStack(spacing: 8) {
                    Button("Сохранить ключ", action: desktop.saveTunnelToken).buttonStyle(PillButtonStyle())
                    Button("Скопировать ID", action: desktop.copyTunnelID).buttonStyle(PillButtonStyle())
                        .disabled(desktop.tunnelID.isEmpty)
                    Button("tunnel-client…", action: desktop.selectTunnelClient).buttonStyle(PillButtonStyle())
                        .disabled(desktop.running)
                }
                HStack(spacing: 14) {
                    Link("Настройки OpenAI Tunnel", destination: URL(string: "https://platform.openai.com/settings/organization/tunnels")!)
                    Link("Добавить в ChatGPT", destination: URL(string: "https://chatgpt.com/#settings/Connectors")!)
                }.font(.system(size: 12))
                Text("Cloud даёт полный доступ к инструментам Figma, включая запись. Доступ к коннектору управляется в ChatGPT.")
                    .font(.system(size: 11)).foregroundStyle(Color.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 12).padding(.horizontal, 16)
        }
    }
}

struct Field: View {
    let placeholder: String
    @Binding var text: String
    var secure = false
    var body: some View {
        Group {
            if secure { SecureField(placeholder, text: $text) } else { TextField(placeholder, text: $text) }
        }
        .textFieldStyle(.plain)
        .font(.system(size: 13))
        .foregroundStyle(Color.primaryText)
        .padding(.vertical, 5).padding(.horizontal, 10)
        .frame(minHeight: 28)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.black.opacity(0.25)))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.white.opacity(0.08), lineWidth: 1))
    }
}

struct JournalView: View {
    @ObservedObject var desktop: Desktop
    var body: some View {
        Card {
            ScrollView {
                Text(desktop.diagnostics.isEmpty ? "Журнал пока пуст." : desktop.diagnostics)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(desktop.diagnostics.isEmpty ? Color.secondaryText : Color.primaryText)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
        }
        .padding(EdgeInsets(top: 4, leading: 20, bottom: 20, trailing: 20))
    }
}

@main
struct FigmaDesktop: App {
    @StateObject private var desktop = Desktop()
    @State private var tab = 0

    var body: some Scene {
        WindowGroup {
            Group {
                if tab == 0 {
                    ScrollView { SettingsView(desktop: desktop) }
                } else {
                    JournalView(desktop: desktop)
                }
            }
            .frame(width: 680)
            .frame(minHeight: 606, maxHeight: .infinity, alignment: .top)
            .background(Color.windowBg.ignoresSafeArea())
            .preferredColorScheme(.dark)
            .tint(Color.accentBlue)
            .navigationTitle("")
            .toolbar {
                if #available(macOS 26.0, *) {
                    ToolbarSpacer(.flexible)
                    // The toolbar keeps items ~4pt from the edge; the cards sit at 20pt.
                    ToolbarItem { TabPicker(tab: $tab).padding(.trailing, 16) }.sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem { TabPicker(tab: $tab).padding(.trailing, 16) }
                }
            }
            .hideWindowTitle()
            .toolbarBackground(Color.windowBg, for: .windowToolbar)
            .onAppear {
                // macOS focuses the first text field (the token) and selects it; start with nothing focused.
                DispatchQueue.main.async { NSApp.windows.forEach { $0.makeFirstResponder(nil) } }
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                desktop.stop()
            }
        }
        .windowResizability(.contentSize)
        .windowToolbarStyle(.unified)
    }
}
