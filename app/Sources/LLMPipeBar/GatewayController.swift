import AppKit
import CryptoKit
import Darwin
import Foundation
import ServiceManagement
import UserNotifications

@MainActor
final class GatewayController: ObservableObject {
    @Published var connectionState: ConnectionState = .stopped
    @Published var config: GatewayConfig = GatewayConfig()
    @Published private(set) var savedConfig: GatewayConfig = GatewayConfig()
    @Published var isBusy: Bool = false
    @Published var busyMessage: String?
    @Published var errorMessage: String?
    @Published var toastMessage: String?
    @Published var lastUpdated: Date?
    @Published var launchBarAtLogin: Bool = false
    @Published var canManageLoginItem: Bool = false
    @Published var lowQuotaAlertsEnabled: Bool = true
    @Published var signingInProvider: BackendProvider?
    @Published var hasClaudeToken: Bool = false
    @Published var codexSignedIn: Bool = false
    @Published var agySignedIn: Bool = false
    @Published var detectedCLIs: (claude: Bool, codex: Bool, agy: Bool) = (false, false, false)

    private static let lowQuotaAlertsKey = "llmpipe.lowQuotaAlertsEnabled"

    private let plistPath: String
    private let installedBinPath: String
    private let session: URLSession
    private var pollTask: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?
    private var signInProcess: Process?
    private var signInCancelled: Bool = false
    private var pollGeneration: UInt64 = 0
    private var isPollError: Bool = false
    private var quotaAlertTracker = QuotaAlertTracker()
    private var didRequestNotificationAuth: Bool = false

    private var canUseNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    var logPath: String {
        "\(config.effectiveDataDir)/llmpipe.log"
    }

    init() {
        let home = NSHomeDirectory()
        self.plistPath = "\(home)/Library/LaunchAgents/dev.llmpipe.gateway.plist"
        self.installedBinPath = "\(home)/.local/bin/llmpipe"

        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.timeoutIntervalForRequest = 12
        sessionConfig.timeoutIntervalForResource = 30
        self.session = URLSession(configuration: sessionConfig)

        self.canManageLoginItem = Bundle.main.bundleURL.pathExtension == "app"
        if UserDefaults.standard.object(forKey: Self.lowQuotaAlertsKey) == nil {
            self.lowQuotaAlertsEnabled = true
        } else {
            self.lowQuotaAlertsEnabled = UserDefaults.standard.bool(forKey: Self.lowQuotaAlertsKey)
        }
        reloadLoginItemStatus()
        loadConfig()
        detectedCLIs = Self.detectInstalledCLIs()
        codexSignedIn = Self.isCodexSignedIn(dataDir: config.llmpipeHome)
        if lowQuotaAlertsEnabled {
            requestNotificationAuthorizationIfNeeded()
        }
        startPolling()
        Task { [weak self] in
            await self?.refreshProviderAuthStatus()
        }
    }

    deinit {
        pollTask?.cancel()
        toastTask?.cancel()
        if let proc = signInProcess, proc.isRunning {
            proc.terminate()
        }
    }

    var isInstalled: Bool {
        FileManager.default.fileExists(atPath: plistPath)
    }

    var isRunning: Bool {
        if case .running = connectionState { return true }
        return false
    }

    var currentStatus: GatewayStatus? {
        if case .running(let status) = connectionState { return status }
        return nil
    }

    var worstQuotaSeverity: QuotaSeverity {
        currentStatus?.worstQuotaSeverity ?? .normal
    }

    func setLowQuotaAlertsEnabled(_ enabled: Bool) {
        lowQuotaAlertsEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: Self.lowQuotaAlertsKey)
        if enabled {
            requestNotificationAuthorizationIfNeeded()
        }
    }

    private func requestNotificationAuthorizationIfNeeded() {
        guard canUseNotifications, !didRequestNotificationAuth else { return }
        didRequestNotificationAuth = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    private func handleQuotaAlerts(for status: GatewayStatus) {
        let alerts = quotaAlertTracker.evaluate(status: status)
        guard lowQuotaAlertsEnabled, canUseNotifications, !alerts.isEmpty else { return }
        requestNotificationAuthorizationIfNeeded()
        let center = UNUserNotificationCenter.current()
        for alert in alerts {
            let content = UNMutableNotificationContent()
            content.title = alert.title
            content.body = alert.body
            content.sound = .default
            let request = UNNotificationRequest(
                identifier: "\(alert.id).\(Int(Date().timeIntervalSince1970))",
                content: content,
                trigger: nil
            )
            center.add(request) { _ in }
        }
    }

    var activePort: Int {
        currentStatus?.port ?? config.port
    }

    var openAIBaseURL: String {
        "http://127.0.0.1:\(activePort)/v1"
    }

    // MARK: - Error Helpers

    func setCommandError(_ message: String) {
        errorMessage = message
        isPollError = false
    }

    func clearError() {
        errorMessage = nil
        isPollError = false
    }

    private func setPollError(_ message: String) {
        errorMessage = message
        isPollError = true
    }

    private func clearPollErrorOnly() {
        if isPollError {
            errorMessage = nil
            isPollError = false
        }
    }

    // MARK: - Polling & Status

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                if let controller = self {
                    await controller.refreshStatus()
                } else {
                    break
                }
                do {
                    try await Task.sleep(for: .seconds(15))
                } catch {
                    break
                }
            }
        }
    }

    func refreshNow() {
        Task {
            await refreshStatus(refreshQuotas: true)
        }
    }

    func refreshStatus(refreshQuotas: Bool = false) async {
        pollGeneration &+= 1
        let generation = pollGeneration

        loadConfig()
        reloadLoginItemStatus()

        guard isInstalled else {
            connectionState = .notInstalled
            lastUpdated = Date()
            return
        }

        guard let baseURL = config.statusURL else {
            connectionState = .stopped
            lastUpdated = Date()
            return
        }
        let url: URL
        if refreshQuotas, var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) {
            comps.queryItems = [URLQueryItem(name: "refresh", value: "1")]
            url = comps.url ?? baseURL
        } else {
            url = baseURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = refreshQuotas ? 25 : 12
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard generation == pollGeneration else { return }

            guard let http = response as? HTTPURLResponse else {
                connectionState = .stopped
                lastUpdated = Date()
                return
            }

            if http.statusCode == 200 {
                let status = try GatewayStatus.parse(from: data)
                connectionState = .running(status)
                codexSignedIn = status.codex.loggedIn || Self.isCodexSignedIn(dataDir: config.llmpipeHome)
                if status.agy.loggedIn {
                    agySignedIn = true
                }
                clearPollErrorOnly()
                handleQuotaAlerts(for: status)
            } else if http.statusCode == 401 || http.statusCode == 403 {
                connectionState = .unauthorized
                setPollError("Gateway rejected Bearer token (HTTP \(http.statusCode)).")
            } else {
                connectionState = .stopped
            }
        } catch {
            guard generation == pollGeneration else { return }
            connectionState = .stopped
        }
        lastUpdated = Date()
    }

    // MARK: - Plist Load & Save

    func loadConfig() {
        guard let dict = readPlistDictionary() else {
            let pendingHome = config.llmpipeHome
            var fresh = GatewayConfig()
            fresh.llmpipeHome = pendingHome
            config = fresh
            savedConfig = fresh
            hasClaudeToken = false
            codexSignedIn = Self.isCodexSignedIn(dataDir: pendingHome)
            return
        }

        let env = dict["EnvironmentVariables"] as? [String: Any] ?? [:]
        var loaded = GatewayConfig()

        if let p = (env["LLMPIPE_PORT"] as? String).flatMap(Int.init), (1...65535).contains(p) {
            loaded.port = p
        }
        if let m = (env["LLMPIPE_MAX_CONCURRENT"] as? String).flatMap(Int.init), m > 0 {
            loaded.maxConcurrent = min(max(m, GatewayConfig.maxConcurrentRange.lowerBound), GatewayConfig.maxConcurrentRange.upperBound)
        }
        if let t = (env["LLMPIPE_TIMEOUT_SECS"] as? String).flatMap(Int.init), t > 0 {
            loaded.timeoutSecs = t
        }
        loaded.llmpipeHome = (env["LLMPIPE_HOME"] as? String) ?? ""
        loaded.token = (env["LLMPIPE_TOKEN"] as? String) ?? ""
        loaded.runAtLoad = (dict["RunAtLoad"] as? Bool) ?? true

        let claudeToken = (env["CLAUDE_CODE_OAUTH_TOKEN"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        hasClaudeToken = !claudeToken.isEmpty
        codexSignedIn = Self.isCodexSignedIn(dataDir: loaded.llmpipeHome)

        config = loaded
        savedConfig = loaded
    }

    /// Saves updated settings into `dev.llmpipe.gateway.plist`, preserving
    /// `CLAUDE_CODE_OAUTH_TOKEN`, `PATH`, `LLMPIPE_MODEL`, `LLMPIPE_CODEX_HOME`,
    /// `LLMPIPE_AGY_PROJECT`, and all other unmanaged keys untouched,
    /// while maintaining `0600` file permissions atomically.
    /// If restarting the gateway fails after writing, restores the previous plist.
    @discardableResult
    func saveConfigAndRestart(_ updated: GatewayConfig) async -> Bool {
        guard (1...65535).contains(updated.port) else {
            setCommandError("Port must be between 1 and 65535.")
            return false
        }
        guard GatewayConfig.maxConcurrentRange.contains(updated.maxConcurrent) else {
            setCommandError("Concurrency must be between \(GatewayConfig.maxConcurrentRange.lowerBound) and \(GatewayConfig.maxConcurrentRange.upperBound).")
            return false
        }
        guard updated.timeoutSecs >= 1 else {
            setCommandError("Timeout must be at least 1 second.")
            return false
        }

        var normalized = updated
        switch Self.validateDataDir(updated.llmpipeHome) {
        case .success(let resolvedDataDir):
            normalized.llmpipeHome = resolvedDataDir
        case .failure(let validationError):
            setCommandError(validationError.message)
            return false
        }

        let previousPlistData = FileManager.default.contents(atPath: plistPath)

        do {
            try FileManager.default.createDirectory(
                atPath: normalized.effectiveDataDir,
                withIntermediateDirectories: true
            )
            let markerPath = "\(normalized.effectiveDataDir)/.llmpipe-root"
            if !FileManager.default.fileExists(atPath: markerPath) {
                try "llmpipe\n".write(toFile: markerPath, atomically: true, encoding: .utf8)
            }
            let updatedLogPath = "\(normalized.effectiveDataDir)/llmpipe.log"
            try writeUpdatedPlist { dict in
                var env = dict["EnvironmentVariables"] as? [String: Any] ?? [:]
                env["LLMPIPE_PORT"] = String(normalized.port)
                env["LLMPIPE_MAX_CONCURRENT"] = String(normalized.maxConcurrent)
                env["LLMPIPE_TIMEOUT_SECS"] = String(normalized.timeoutSecs)

                Self.setOrRemove(&env, key: "LLMPIPE_HOME", value: normalized.llmpipeHome)
                Self.setOrRemove(&env, key: "LLMPIPE_TOKEN", value: normalized.token)

                dict["EnvironmentVariables"] = env
                dict["RunAtLoad"] = normalized.runAtLoad
                dict["KeepAlive"] = normalized.runAtLoad
                dict["StandardOutPath"] = updatedLogPath
                dict["StandardErrorPath"] = updatedLogPath
            }
            config = normalized
            savedConfig = normalized
            clearError()
        } catch {
            setCommandError("Failed to save plist: \(error.localizedDescription)")
            return false
        }

        let restarted = await runLLMPipeSubcommand("restart", busyLabel: "Restarting gateway...")
        if restarted {
            showToast("Settings saved ✓")
            return true
        } else {
            let restartError = errorMessage ?? "Gateway restart failed."
            if let previousPlistData {
                do {
                    try writeRawPlistData(previousPlistData)
                    loadConfig()
                } catch {
                    setCommandError("Restart failed and could not restore previous plist: \(error.localizedDescription)")
                    return false
                }
                let rollbackRestarted = await runLLMPipeSubcommand("restart", busyLabel: "Restoring previous gateway...")
                if rollbackRestarted {
                    setCommandError("Restart failed; previous settings restored and gateway restarted. \(restartError)")
                } else {
                    let rollbackError = errorMessage ?? "Rollback restart failed."
                    setCommandError("Restart failed; previous settings restored, but restarting previous gateway also failed (\(rollbackError)). Original error: \(restartError)")
                }
            } else {
                setCommandError("Restart failed and no previous plist was available to restore. \(restartError)")
            }
            return false
        }
    }

    func setRunAtLoad(_ enabled: Bool) {
        guard isInstalled else { return }
        do {
            try writeUpdatedPlist { dict in
                dict["RunAtLoad"] = enabled
                dict["KeepAlive"] = enabled
            }
            config.runAtLoad = enabled
            savedConfig.runAtLoad = enabled
            clearError()
            showToast(enabled ? "Gateway will launch at login" : "Gateway login launch disabled")
        } catch {
            setCommandError("Failed to update RunAtLoad: \(error.localizedDescription)")
        }
    }

    struct ValidationError: Error {
        let message: String
    }

    private static func isOwnedDataDir(_ standardizedPath: String) -> Bool {
        let marker = (standardizedPath as NSString).appendingPathComponent(".llmpipe-root")
        return FileManager.default.fileExists(atPath: marker)
    }

    static func validateDataDir(_ raw: String) -> Result<String, ValidationError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return .success("")
        }
        let expanded = (trimmed as NSString).expandingTildeInPath
        guard expanded.hasPrefix("/") else {
            return .failure(ValidationError(message: "Data directory must be an absolute path (or start with ~/), e.g. /Volumes/SSD/llmpipe."))
        }
        let standardized = (expanded as NSString).standardizingPath
        let homeDir = (NSHomeDirectory() as NSString).standardizingPath
        let forbidden: Set<String> = [
            "/",
            homeDir,
            ((homeDir as NSString).appendingPathComponent(".codex") as NSString).standardizingPath,
            ((homeDir as NSString).appendingPathComponent(".claude") as NSString).standardizingPath,
            ((homeDir as NSString).appendingPathComponent("Desktop") as NSString).standardizingPath,
            ((homeDir as NSString).appendingPathComponent("Documents") as NSString).standardizingPath,
            ((homeDir as NSString).appendingPathComponent("Downloads") as NSString).standardizingPath,
        ]
        if forbidden.contains(standardized) {
            return .failure(ValidationError(message: "Data directory cannot be /, your home directory, ~/.codex, ~/.claude, Desktop, Documents, or Downloads."))
        }

        let fm = FileManager.default
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: standardized, isDirectory: &isDir) {
            if !isDir.boolValue {
                return .failure(ValidationError(message: "Choose an empty folder or an existing LLMPipe data directory."))
            }
            if !isOwnedDataDir(standardized) {
                let contents = (try? fm.contentsOfDirectory(atPath: standardized)) ?? []
                if !contents.isEmpty {
                    return .failure(ValidationError(message: "Choose an empty folder or an existing LLMPipe data directory."))
                }
            }
        }
        return .success(standardized)
    }

    func chooseDataDir(initialPath: String? = nil, onSelect: ((String) -> Void)? = nil) {
        let panel = NSOpenPanel()
        panel.prompt = "Select"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false

        let rawStart = (initialPath?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? initialPath!.trimmingCharacters(in: .whitespacesAndNewlines)
            : config.effectiveDataDir
        let expandedStart = (rawStart as NSString).expandingTildeInPath
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: expandedStart, isDirectory: &isDir), isDir.boolValue {
            panel.directoryURL = URL(fileURLWithPath: expandedStart)
        } else {
            let parent = (expandedStart as NSString).deletingLastPathComponent
            if FileManager.default.fileExists(atPath: parent) {
                panel.directoryURL = URL(fileURLWithPath: parent)
            }
        }

        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK, let url = panel.url {
            switch Self.validateDataDir(url.path) {
            case .success(let validated):
                clearError()
                if let onSelect {
                    onSelect(validated)
                } else {
                    config.llmpipeHome = validated
                }
            case .failure(let validationError):
                setCommandError(validationError.message)
            }
        }
    }

    private static func setOrRemove(_ env: inout [String: Any], key: String, value: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            env.removeValue(forKey: key)
        } else {
            env[key] = trimmed
        }
    }

    private func readPlistDictionary() -> [String: Any]? {
        guard let data = FileManager.default.contents(atPath: plistPath) else { return nil }
        guard let obj = try? PropertyListSerialization.propertyList(
            from: data,
            options: [],
            format: nil
        ) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private func writeUpdatedPlist(_ mutate: (inout [String: Any]) -> Void) throws {
        guard var dict = readPlistDictionary() else {
            throw NSError(
                domain: "LLMPipeBar",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "LaunchAgent plist not found at \(plistPath)"]
            )
        }
        mutate(&dict)

        let xmlData = try PropertyListSerialization.data(
            fromPropertyList: dict,
            format: .xml,
            options: 0
        )
        try writeRawPlistData(xmlData)
    }

    private func writeRawPlistData(_ xmlData: Data) throws {
        let targetURL = URL(fileURLWithPath: plistPath)
        let dirURL = targetURL.deletingLastPathComponent()
        let tempURL = dirURL.appendingPathComponent(".dev.llmpipe.gateway.plist.\(UUID().uuidString).tmp")

        let created = FileManager.default.createFile(
            atPath: tempURL.path,
            contents: xmlData,
            attributes: [.posixPermissions: NSNumber(value: Int16(0o600))]
        )
        guard created else {
            throw NSError(
                domain: "LLMPipeBar",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Could not create temporary plist file"]
            )
        }

        do {
            try FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o600))],
                ofItemAtPath: tempURL.path
            )
            _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tempURL)
            try FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o600))],
                ofItemAtPath: plistPath
            )
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }
    }

    // MARK: - Launch Menu Bar App at Login (SMAppService)

    func reloadLoginItemStatus() {
        guard canManageLoginItem else {
            launchBarAtLogin = false
            return
        }
        launchBarAtLogin = (SMAppService.mainApp.status == .enabled)
    }

    func setLaunchBarAtLogin(_ enabled: Bool) {
        guard canManageLoginItem else {
            setCommandError("Login item requires running from LLMPipeBar.app bundle.")
            launchBarAtLogin = false
            return
        }
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            reloadLoginItemStatus()
            clearError()
            showToast(launchBarAtLogin ? "Menu bar app will launch at login" : "Menu bar app login launch disabled")
        } catch {
            reloadLoginItemStatus()
            setCommandError("Login item error: \(error.localizedDescription)")
        }
    }

    // MARK: - Daemon Actions

    func startGateway() async {
        _ = await runLLMPipeSubcommand("start", busyLabel: "Starting gateway...")
    }

    func stopGateway() async {
        _ = await runLLMPipeSubcommand("stop", busyLabel: "Stopping gateway...")
    }

    func restartGateway() async {
        _ = await runLLMPipeSubcommand("restart", busyLabel: "Restarting gateway...")
    }

    func resetGateway() async {
        let ok = await runLLMPipeSubcommand("reset", busyLabel: "Resetting caches...")
        if ok {
            showToast("Caches and logs cleared")
        }
    }

    private func configuredDataDirEnv() -> [String: String] {
        let trimmed = config.llmpipeHome.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [:] }
        if case .success(let resolved) = Self.validateDataDir(trimmed), !resolved.isEmpty {
            return ["LLMPIPE_HOME": resolved]
        }
        return [:]
    }

    func uninstallGateway() async {
        isBusy = true
        busyMessage = "Uninstalling llmpipe..."
        clearError()

        let effectiveRoot = (config.effectiveDataDir as NSString).standardizingPath
        let extraEnv = configuredDataDirEnv()

        if let binPath = findLLMPipeBinary(syncBundled: false) {
            let result = await Self.runProcess(executable: binPath, arguments: ["uninstall"], extraEnv: extraEnv)
            if result.exitCode != 0 {
                isBusy = false
                busyMessage = nil
                let msg = result.combinedOutput.isEmpty
                    ? "Uninstall failed (exit \(result.exitCode))."
                    : result.combinedOutput
                setCommandError(msg)
                return
            }
        }

        // Remove installed binary and any residual state only inside an owned data root.
        let fm = FileManager.default
        let home = NSHomeDirectory()
        try? fm.removeItem(atPath: installedBinPath)
        try? fm.removeItem(atPath: "\(home)/.gemini/config/agents/llmpipe.md")
        if case .success(let safeRoot) = Self.validateDataDir(effectiveRoot),
           !safeRoot.isEmpty,
           Self.isOwnedDataDir(safeRoot) {
            try? fm.removeItem(atPath: "\(safeRoot)/codex")
            try? fm.removeItem(atPath: "\(safeRoot)/cwd")
            try? fm.removeItem(atPath: "\(safeRoot)/.llmpipe-root")
            try? fm.removeItem(atPath: "\(safeRoot)/.DS_Store")
            if let contents = try? fm.contentsOfDirectory(atPath: safeRoot), contents.isEmpty {
                try? fm.removeItem(atPath: safeRoot)
            }
        }

        if canManageLoginItem && SMAppService.mainApp.status == .enabled {
            try? await SMAppService.mainApp.unregister()
        }

        isBusy = false
        busyMessage = nil
        NSApplication.shared.terminate(nil)
    }

    @discardableResult
    private func runLLMPipeSubcommand(_ subcommand: String, busyLabel: String) async -> Bool {
        let shouldSync = (subcommand == "start" || subcommand == "restart")
        guard let bin = findLLMPipeBinary(syncBundled: shouldSync) else {
            setCommandError("Could not find llmpipe binary. Install llmpipe first.")
            return false
        }

        isBusy = true
        busyMessage = busyLabel
        clearError()

        let result = await Self.runProcess(
            executable: bin,
            arguments: [subcommand],
            extraEnv: configuredDataDirEnv()
        )

        isBusy = false
        busyMessage = nil

        let succeeded = (result.exitCode == 0)
        if !succeeded {
            let msg = result.combinedOutput.isEmpty
                ? "`llmpipe \(subcommand)` failed (exit \(result.exitCode))."
                : result.combinedOutput
            setCommandError(msg)
        }

        // Give launchd a brief moment to bind or release the port before polling.
        try? await Task.sleep(for: .milliseconds(350))
        await refreshStatus()
        return succeeded
    }

    // MARK: - Headless Setup & CLI Detection

    nonisolated static func findExecutable(_ name: String) -> String? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var dirs = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "/usr/bin",
        ]
        if let envPath = ProcessInfo.processInfo.environment["PATH"] {
            for component in envPath.split(separator: ":") {
                let dir = String(component)
                if !dir.isEmpty && !dirs.contains(dir) {
                    dirs.append(dir)
                }
            }
        }

        for dir in dirs {
            let candidate = "\(dir)/\(name)"
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    nonisolated static func detectInstalledCLIs() -> (claude: Bool, codex: Bool, agy: Bool) {
        (
            claude: findExecutable("claude") != nil,
            codex: findExecutable("codex") != nil,
            agy: findExecutable("agy") != nil
        )
    }

    nonisolated static func isCodexSignedIn(dataDir: String) -> Bool {
        let trimmed = dataDir.trimmingCharacters(in: .whitespacesAndNewlines)
        let root = trimmed.isEmpty
            ? "\(NSHomeDirectory())/.llmpipe"
            : (trimmed as NSString).expandingTildeInPath
        let authPath = "\((root as NSString).standardizingPath)/codex/auth.json"
        return FileManager.default.fileExists(atPath: authPath)
    }

    func checkAgySignedIn() async -> Bool {
        guard let agyPath = Self.findExecutable("agy") else { return false }
        let result = await Self.runProcess(executable: agyPath, arguments: ["login", "--status"])
        return result.exitCode == 0
    }

    func refreshProviderAuthStatus(dataDir: String? = nil) async {
        detectedCLIs = Self.detectInstalledCLIs()
        let effectiveDir = dataDir ?? config.llmpipeHome
        codexSignedIn = Self.isCodexSignedIn(dataDir: effectiveDir)
            || (currentStatus?.codex.loggedIn == true)
        if isRunning {
            // Avoid spawning `agy` while the gateway is running so we never
            // collide with an active `agy` chat turn on its local store.
            agySignedIn = currentStatus?.agy.loggedIn == true
        } else {
            agySignedIn = await checkAgySignedIn()
        }
    }

    /// Installs and starts the gateway headlessly without launching Terminal.
    /// Returns `nil` on success, or a concise error message on failure.
    /// Never logs or prints `claudeToken`.
    func installHeadless(
        port: Int,
        dataDir: String,
        claudeToken: String,
        enableClaude: Bool = true
    ) async -> String? {
        guard (1...65535).contains(port) else {
            return "Port must be between 1 and 65535."
        }

        let validatedHome: String
        switch Self.validateDataDir(dataDir) {
        case .success(let resolved):
            validatedHome = resolved
        case .failure(let validationError):
            return validationError.message
        }

        let trimmedToken = claudeToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if enableClaude && trimmedToken.isEmpty {
            return "Paste your Claude OAuth token to continue."
        }

        let binPath: String
        do {
            if let synced = try syncBundledBinaryIfNeeded() {
                binPath = synced
            } else if let existing = findLLMPipeBinary(syncBundled: false) {
                binPath = existing
            } else {
                return "Bundled llmpipe binary not found."
            }
        } catch {
            return "Failed to prepare llmpipe binary: \(error.localizedDescription)"
        }

        isBusy = true
        busyMessage = "Setting up gateway..."
        clearError()

        var extraEnv: [String: String] = [
            "LLMPIPE_PORT": String(port),
        ]
        var unsetEnv: [String] = []
        if enableClaude {
            extraEnv["CLAUDE_CODE_OAUTH_TOKEN"] = trimmedToken
            unsetEnv.append("LLMPIPE_SKIP_CLAUDE")
        } else {
            extraEnv["LLMPIPE_SKIP_CLAUDE"] = "1"
            unsetEnv.append("CLAUDE_CODE_OAUTH_TOKEN")
        }
        if !validatedHome.isEmpty {
            extraEnv["LLMPIPE_HOME"] = validatedHome
        }

        let result = await Self.runProcess(
            executable: binPath,
            arguments: ["install"],
            extraEnv: extraEnv,
            unsetEnv: unsetEnv
        )

        isBusy = false
        busyMessage = nil

        guard result.exitCode == 0 else {
            let raw = trimmedToken.isEmpty
                ? result.combinedOutput
                : result.combinedOutput.replacingOccurrences(of: trimmedToken, with: "[redacted]")
            let firstLine = raw
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first { !$0.isEmpty }
            return firstLine ?? "Setup failed (exit \(result.exitCode))."
        }

        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(500))
            await refreshStatus()
            if isRunning {
                return nil
            }
        }
        return "Gateway installed but did not start on port \(port); check Logs."
    }

    // MARK: - In-App Sign-In & Provider Auth

    func signInCodex(dataDir: String? = nil) async {
        guard signingInProvider == nil else { return }
        guard let codexBin = Self.findExecutable("codex") else {
            setCommandError("Codex CLI (`codex`) not found. Install it first.")
            return
        }

        let codexHome: String
        if let dataDir {
            let root: String
            switch Self.validateDataDir(dataDir) {
            case .success(let validated):
                root = validated.isEmpty ? "\(NSHomeDirectory())/.llmpipe" : validated
            case .failure(let err):
                setCommandError(err.message)
                return
            }
            let fm = FileManager.default
            do {
                try fm.createDirectory(
                    atPath: root,
                    withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700]
                )
                let marker = (root as NSString).appendingPathComponent(".llmpipe-root")
                if !fm.fileExists(atPath: marker) {
                    try "llmpipe\n".write(toFile: marker, atomically: true, encoding: .utf8)
                }
            } catch {
                setCommandError("Could not prepare data directory: \(error.localizedDescription)")
                return
            }
            codexHome = "\(root)/codex"
        } else {
            let root = config.effectiveDataDir
            let fm = FileManager.default
            try? fm.createDirectory(
                atPath: root,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            let marker = (root as NSString).appendingPathComponent(".llmpipe-root")
            if !fm.fileExists(atPath: marker) {
                try? "llmpipe\n".write(toFile: marker, atomically: true, encoding: .utf8)
            }
            codexHome = currentStatus?.codex.home ?? "\(root)/codex"
        }

        do {
            try FileManager.default.createDirectory(
                atPath: codexHome,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            setCommandError("Could not prepare Codex auth directory: \(error.localizedDescription)")
            return
        }

        signingInProvider = .codex
        signInCancelled = false
        clearError()

        let result = await runSignInProcess(
            executable: codexBin,
            arguments: ["login"],
            extraEnv: ["CODEX_HOME": codexHome]
        )

        signingInProvider = nil
        if signInCancelled {
            signInCancelled = false
            return
        }

        if result.exitCode == 0 {
            codexSignedIn = true
            showToast("Codex signed in ✓")
            await refreshStatus()
        } else {
            let firstLine = result.combinedOutput
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first { !$0.isEmpty }
            setCommandError(firstLine ?? "Codex sign-in failed (exit \(result.exitCode)).")
        }
    }

    func signInAgy() async {
        guard signingInProvider == nil else { return }
        guard let agyBin = Self.findExecutable("agy") else {
            setCommandError("Agy CLI (`agy`) not found. Install it first.")
            return
        }

        signingInProvider = .agy
        signInCancelled = false
        clearError()

        let result = await runSignInProcess(
            executable: agyBin,
            arguments: ["login"]
        )

        signingInProvider = nil
        if signInCancelled {
            signInCancelled = false
            return
        }

        if result.exitCode == 0 {
            agySignedIn = true
            showToast("Agy signed in ✓")
            await refreshStatus()
        } else {
            let firstLine = result.combinedOutput
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first { !$0.isEmpty }
            setCommandError(firstLine ?? "Agy sign-in failed (exit \(result.exitCode)).")
        }
    }

    func cancelSignIn() {
        signInCancelled = true
        if let proc = signInProcess, proc.isRunning {
            proc.terminate()
        }
        signInProcess = nil
        signingInProvider = nil
    }

    @discardableResult
    func saveClaudeToken(_ token: String) async -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            setCommandError("Paste your Claude OAuth token before saving.")
            return false
        }
        guard isInstalled else {
            setCommandError("Gateway is not installed yet.")
            return false
        }

        let previousPlistData = FileManager.default.contents(atPath: plistPath)

        do {
            try writeUpdatedPlist { dict in
                var env = dict["EnvironmentVariables"] as? [String: Any] ?? [:]
                env["CLAUDE_CODE_OAUTH_TOKEN"] = trimmed
                env.removeValue(forKey: "LLMPIPE_SKIP_CLAUDE")
                dict["EnvironmentVariables"] = env
            }
            hasClaudeToken = true
            clearError()
        } catch {
            setCommandError("Failed to save Claude token: \(error.localizedDescription)")
            return false
        }

        let restarted = await runLLMPipeSubcommand("restart", busyLabel: "Restarting gateway...")
        if restarted {
            showToast("Claude OAuth token saved ✓")
            return true
        } else {
            let restartError = errorMessage ?? "Gateway restart failed."
            if let previousPlistData {
                try? writeRawPlistData(previousPlistData)
                loadConfig()
                _ = await runLLMPipeSubcommand("restart", busyLabel: "Restoring previous gateway...")
            }
            setCommandError("Failed to apply Claude token: \(restartError)")
            return false
        }
    }

    func copyClaudeSetupCommand() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("claude setup-token", forType: .string)
        showToast("Copied \"claude setup-token\"")
    }

    func openClaudeSetupInTerminal() {
        launchInTerminal(command: "claude setup-token")
    }

    func copyBaseURL() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(openAIBaseURL, forType: .string)
        showToast("Copied ✓")
    }

    private func runSignInProcess(
        executable: String,
        arguments: [String],
        extraEnv: [String: String] = [:]
    ) async -> CommandResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments

        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let extraPath = "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        env["PATH"] = env["PATH"].map { "\($0):\(extraPath)" } ?? extraPath
        for (k, v) in extraEnv {
            env[k] = v
        }
        process.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = outPipe
        process.standardError = errPipe

        do {
            try process.run()
        } catch {
            return CommandResult(exitCode: -1, stdout: "", stderr: error.localizedDescription)
        }

        signInProcess = process

        let result = await Task.detached(priority: .userInitiated) {
            Self.drainAndWaitSync(process: process, outPipe: outPipe, errPipe: errPipe, timeoutSeconds: nil)
        }.value

        if signInProcess === process {
            signInProcess = nil
        }
        return result
    }

    // MARK: - Terminal & Utility Actions

    func openLog() {
        let logURL = URL(fileURLWithPath: logPath)
        if FileManager.default.fileExists(atPath: logPath) {
            NSWorkspace.shared.open(logURL)
        } else {
            let cmd = "tail -F \(Self.shellQuote(logPath))"
            launchInTerminal(command: cmd)
        }
    }

    func readLogTail(maxBytes: Int = 65_536, maxLines: Int = 200) -> (text: String, sizeBytes: UInt64) {
        let path = logPath
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: path),
              let fileSize = attrs[.size] as? UInt64 else {
            return ("", 0)
        }
        guard fileSize > 0, let handle = FileHandle(forReadingAtPath: path) else {
            return ("", fileSize)
        }
        defer { try? handle.close() }

        let truncatedStart = fileSize > UInt64(maxBytes)
        if truncatedStart {
            let offset = fileSize - UInt64(maxBytes)
            try? handle.seek(toOffset: offset)
        }
        let data = (try? handle.readToEnd()) ?? Data()
        var text = String(decoding: data, as: UTF8.self)
        if truncatedStart, let firstNewline = text.firstIndex(of: "\n") {
            text = String(text[text.index(after: firstNewline)...])
        }
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        if lines.last == "" {
            lines.removeLast()
        }
        let tail = lines.suffix(maxLines).joined(separator: "\n")
        return (tail, fileSize)
    }

    func clearLog() {
        let path = logPath
        let fm = FileManager.default
        if fm.fileExists(atPath: path) {
            do {
                let handle = try FileHandle(forWritingTo: URL(fileURLWithPath: path))
                defer { try? handle.close() }
                try handle.truncate(atOffset: 0)
            } catch {
                setCommandError("Failed to clear logs: \(error.localizedDescription)")
                return
            }
        }
        let backupPath = "\(path).1"
        if fm.fileExists(atPath: backupPath) {
            try? fm.removeItem(atPath: backupPath)
        }
        clearError()
        showToast("Logs cleared ✓")
    }

    func copyLogText(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showToast("Copied ✓")
    }

    /// Launches a command in Terminal.app via an ephemeral `0700` `.command` script,
    /// avoiding shell injection and AppleScript Automation TCC prompts.
    private func launchInTerminal(command: String) {
        let fm = FileManager.default
        let scriptURL = fm.temporaryDirectory
            .appendingPathComponent("llmpipe-\(UUID().uuidString).command")
        let script = """
        #!/bin/bash
        trap 'rm -f "$0"' EXIT
        \(command)
        """

        let created = fm.createFile(
            atPath: scriptURL.path,
            contents: Data(script.utf8),
            attributes: [.posixPermissions: NSNumber(value: Int16(0o700))]
        )
        guard created else {
            setCommandError("Could not create temporary Terminal script.")
            return
        }

        do {
            try fm.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o700))],
                ofItemAtPath: scriptURL.path
            )
        } catch {
            try? fm.removeItem(at: scriptURL)
            setCommandError("Could not set permissions on temporary Terminal script: \(error.localizedDescription)")
            return
        }

        Task { [weak self] in
            let result = await Self.runProcess(executable: "/usr/bin/open", arguments: ["-a", "Terminal", scriptURL.path])
            if result.exitCode != 0 {
                try? FileManager.default.removeItem(at: scriptURL)
                let msg = result.combinedOutput.isEmpty
                    ? "Failed to open Terminal (exit \(result.exitCode))."
                    : result.combinedOutput
                self?.setCommandError(msg)
            }
        }
    }

    private func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled {
                self?.toastMessage = nil
            }
        }
    }

    // MARK: - Bundled Binary Sync & Discovery

    private func bundledLLMPipeURL() -> URL? {
        guard let url = Bundle.main.url(forResource: "llmpipe", withExtension: nil),
              FileManager.default.isExecutableFile(atPath: url.path) else {
            return nil
        }
        return url
    }

    /// Copies the bundled `llmpipe` binary atomically to `~/.local/bin/llmpipe` (`0755`)
    /// whenever `~/.local/bin/llmpipe` is missing or its SHA-256 digest differs from the bundled binary.
    /// Returns `~/.local/bin/llmpipe` when a bundled binary is present, or `nil` otherwise.
    private func syncBundledBinaryIfNeeded() throws -> String? {
        guard let bundledURL = bundledLLMPipeURL() else {
            return nil
        }

        let fm = FileManager.default
        let destURL = URL(fileURLWithPath: installedBinPath)
        let dirURL = destURL.deletingLastPathComponent()

        if !needsBinarySync(bundledURL: bundledURL, installedURL: destURL) {
            return installedBinPath
        }

        try fm.createDirectory(at: dirURL, withIntermediateDirectories: true)

        let tempURL = dirURL.appendingPathComponent(".llmpipe.\(UUID().uuidString).tmp")
        do {
            try fm.copyItem(at: bundledURL, to: tempURL)
            try fm.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o755))],
                ofItemAtPath: tempURL.path
            )
            // Strip Gatekeeper quarantine xattr so launchd is not blocked when
            // running the synced binary copied out of a downloaded .app bundle.
            _ = Darwin.removexattr(tempURL.path, "com.apple.quarantine", 0)
            if fm.fileExists(atPath: destURL.path) {
                _ = try fm.replaceItemAt(destURL, withItemAt: tempURL)
            } else {
                try fm.moveItem(at: tempURL, to: destURL)
            }
            try fm.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o755))],
                ofItemAtPath: destURL.path
            )
        } catch {
            try? fm.removeItem(at: tempURL)
            throw error
        }

        return installedBinPath
    }

    private func needsBinarySync(bundledURL: URL, installedURL: URL) -> Bool {
        let fm = FileManager.default
        guard fm.isExecutableFile(atPath: installedURL.path) else {
            return true
        }
        guard let bundledDigest = Self.sha256Digest(of: bundledURL),
              let installedDigest = Self.sha256Digest(of: installedURL) else {
            return true
        }
        return bundledDigest != installedDigest
    }

    private nonisolated static func sha256Digest(of url: URL) -> SHA256Digest? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        var hasher = SHA256()
        while autoreleasepool(invoking: {
            let chunk = handle.readData(ofLength: 64 * 1024)
            guard !chunk.isEmpty else { return false }
            hasher.update(data: chunk)
            return true
        }) {}
        return hasher.finalize()
    }

    private func findLLMPipeBinary(syncBundled: Bool) -> String? {
        if syncBundled, let synced = try? syncBundledBinaryIfNeeded() {
            return synced
        }

        let fm = FileManager.default

        if let dict = readPlistDictionary(),
           let args = dict["ProgramArguments"] as? [String],
           let first = args.first,
           fm.isExecutableFile(atPath: first) {
            return first
        }

        if fm.isExecutableFile(atPath: installedBinPath) {
            return installedBinPath
        }

        if let bundled = bundledLLMPipeURL() {
            return bundled.path
        }

        var candidates = [
            "/opt/homebrew/bin/llmpipe",
            "/usr/local/bin/llmpipe",
        ]
        if let envPath = ProcessInfo.processInfo.environment["PATH"] {
            for dir in envPath.split(separator: ":") {
                candidates.append("\(dir)/llmpipe")
            }
        }

        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    // MARK: - Helpers

    nonisolated static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private struct CommandResult: Sendable {
        let exitCode: Int32
        let stdout: String
        let stderr: String

        var combinedOutput: String {
            [stderr, stdout]
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: "\n")
        }
    }

    /// Runs a subprocess while draining stdout and stderr concurrently before waiting
    /// for exit so a child filling either OS pipe buffer can never deadlock.
    private nonisolated static func runProcess(
        executable: String,
        arguments: [String],
        extraEnv: [String: String] = [:],
        unsetEnv: [String] = []
    ) async -> CommandResult {
        await Task.detached(priority: .userInitiated) {
            runProcessSync(executable: executable, arguments: arguments, extraEnv: extraEnv, unsetEnv: unsetEnv)
        }.value
    }

    private nonisolated static func runProcessSync(
        executable: String,
        arguments: [String],
        extraEnv: [String: String] = [:],
        unsetEnv: [String] = []
    ) -> CommandResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments

        // Ensure common user binary locations are in PATH for launchd/app-bundle runs.
        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let extraPath = "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        env["PATH"] = env["PATH"].map { "\($0):\(extraPath)" } ?? extraPath
        for key in unsetEnv {
            env.removeValue(forKey: key)
        }
        for (k, v) in extraEnv {
            env[k] = v
        }
        process.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe

        do {
            try process.run()
        } catch {
            return CommandResult(
                exitCode: -1,
                stdout: "",
                stderr: error.localizedDescription
            )
        }

        return drainAndWaitSync(process: process, outPipe: outPipe, errPipe: errPipe)
    }

    private nonisolated static func drainAndWaitSync(
        process: Process,
        outPipe: Pipe,
        errPipe: Pipe,
        timeoutSeconds: TimeInterval? = 60
    ) -> CommandResult {
        final class PipeBox: @unchecked Sendable {
            var data = Data()
        }
        let outBox = PipeBox()
        let errBox = PipeBox()

        let readQueue = DispatchQueue.global(qos: .userInitiated)
        let readGroup = DispatchGroup()

        readGroup.enter()
        readQueue.async {
            outBox.data = outPipe.fileHandleForReading.readDataToEndOfFile()
            readGroup.leave()
        }

        readGroup.enter()
        readQueue.async {
            errBox.data = errPipe.fileHandleForReading.readDataToEndOfFile()
            readGroup.leave()
        }

        let exitSemaphore = DispatchSemaphore(value: 0)
        readQueue.async {
            process.waitUntilExit()
            exitSemaphore.signal()
        }

        var timedOut = false
        if let timeoutSeconds {
            if exitSemaphore.wait(timeout: .now() + timeoutSeconds) == .timedOut {
                timedOut = true
                if process.isRunning {
                    process.terminate()
                    if exitSemaphore.wait(timeout: .now() + 2) == .timedOut, process.isRunning {
                        Darwin.kill(process.processIdentifier, SIGKILL)
                        _ = exitSemaphore.wait(timeout: .now() + 2)
                    }
                }
            }
        } else {
            exitSemaphore.wait()
        }

        if readGroup.wait(timeout: .now() + 2) == .timedOut {
            try? outPipe.fileHandleForReading.close()
            try? errPipe.fileHandleForReading.close()
            _ = readGroup.wait(timeout: .now() + 1)
        }

        let stdout = String(data: outBox.data, encoding: .utf8) ?? ""
        let stderr = String(data: errBox.data, encoding: .utf8) ?? ""
        if timedOut {
            let seconds = Int(timeoutSeconds ?? 60)
            let timeoutMsg = "Command timed out after \(seconds)s."
            let mergedErr = stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? timeoutMsg
                : "\(stderr)\n\(timeoutMsg)"
            return CommandResult(
                exitCode: -1,
                stdout: stdout,
                stderr: mergedErr
            )
        }

        return CommandResult(
            exitCode: process.terminationStatus,
            stdout: stdout,
            stderr: stderr
        )
    }
}
