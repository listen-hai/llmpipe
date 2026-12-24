import AppKit
import Foundation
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
    @Published var routingConfig: RoutingConfig = .empty
    @Published var availableModels: [String] = []
    @Published var isSavingRouting: Bool = false
    @Published var hasLoadedRouting: Bool = false

    private static let lowQuotaAlertsKey = "llmpipe.lowQuotaAlertsEnabled"

    let plistPath: String
    let installedBinPath: String
    private let session: URLSession
    private var pollTask: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?
    var signInProcess: Process?
    var signInCancelled: Bool = false
    private var pollGeneration: UInt64 = 0
    private var isRefreshingOnDemand: Bool = false
    private var isPollError: Bool = false
    private var quotaAlertTracker = QuotaAlertTracker()
    private var didRequestNotificationAuth: Bool = false
    private var routingGeneration: UInt64 = 0
    private var modelsGeneration: UInt64 = 0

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
        sessionConfig.timeoutIntervalForResource = 35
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

    // MARK: - Error & Toast Helpers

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

    func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled {
                self?.toastMessage = nil
            }
        }
    }

    // MARK: - Polling & Status

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            var didInitialAuthRefresh = false
            while !Task.isCancelled {
                if let controller = self {
                    if !controller.isRefreshingOnDemand {
                        await controller.refreshStatus()
                        if !didInitialAuthRefresh {
                            didInitialAuthRefresh = true
                            await controller.refreshProviderAuthStatus()
                        }
                    }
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
        guard !isRefreshingOnDemand else { return }
        Task {
            await refreshStatus(refreshQuotas: true)
        }
    }

    func refreshStatus(refreshQuotas: Bool = false) async {
        if refreshQuotas {
            guard !isRefreshingOnDemand else { return }
            isRefreshingOnDemand = true
        } else if isRefreshingOnDemand {
            return
        }
        defer {
            if refreshQuotas {
                isRefreshingOnDemand = false
            }
        }

        pollGeneration &+= 1
        let generation = pollGeneration

        loadConfig()
        reloadLoginItemStatus()

        guard isInstalled else {
            connectionState = .notInstalled
            lastUpdated = Date()
            return
        }

        guard let url = refreshQuotas ? config.statusRefreshURL : config.statusURL else {
            if !(refreshQuotas && isRunning) {
                connectionState = .stopped
            }
            lastUpdated = Date()
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = refreshQuotas ? "POST" : "GET"
        request.timeoutInterval = refreshQuotas ? 30 : 12
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard generation == pollGeneration else { return }

            guard let http = response as? HTTPURLResponse else {
                if !(refreshQuotas && isRunning) {
                    connectionState = .stopped
                }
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
                if !hasLoadedRouting {
                    await loadRouting()
                    await loadAvailableModels()
                } else if refreshQuotas || availableModels.isEmpty {
                    await loadAvailableModels()
                }
            } else if http.statusCode == 401 || http.statusCode == 403 {
                connectionState = .unauthorized
                hasLoadedRouting = false
                availableModels = []
                setPollError("Gateway rejected Bearer token (HTTP \(http.statusCode)).")
            } else if !(refreshQuotas && isRunning) {
                connectionState = .stopped
                hasLoadedRouting = false
                availableModels = []
            }
        } catch {
            guard generation == pollGeneration else { return }
            if !(refreshQuotas && isRunning) {
                connectionState = .stopped
                hasLoadedRouting = false
                availableModels = []
            }
        }
        lastUpdated = Date()
    }

    // MARK: - Routing Rules

    private struct ModelsListResponse: Decodable {
        struct ModelEntry: Decodable {
            let id: String
        }
        let data: [ModelEntry]
    }

    func loadAvailableModels() async {
        guard let url = config.modelsURL else { return }

        modelsGeneration &+= 1
        let gen = modelsGeneration

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 12
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard gen == modelsGeneration else { return }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                return
            }
            let decoded = try JSONDecoder().decode(ModelsListResponse.self, from: data)
            let aliasKeys = Set(routingConfig.aliases.keys)
            var seen = Set<String>()
            var filtered: [String] = []
            for entry in decoded.data {
                let id = entry.id.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !id.isEmpty, !aliasKeys.contains(id), seen.insert(id).inserted else { continue }
                filtered.append(id)
            }
            availableModels = filtered
        } catch {
            // Silent failure on background/initial load
        }
    }

    func loadRouting() async {
        guard let url = config.routingURL else { return }

        routingGeneration &+= 1
        let gen = routingGeneration

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 12
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard gen == routingGeneration else { return }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                return
            }
            let decoded = try JSONDecoder().decode(RoutingConfig.self, from: data)
            routingConfig = decoded
            hasLoadedRouting = true
        } catch {
            // Silent failure on background/initial load
        }
    }

    @discardableResult
    func saveRouting(_ next: RoutingConfig) async -> Bool {
        guard !isSavingRouting else { return false }
        guard let url = config.routingURL else {
            setCommandError("Invalid gateway routing URL.")
            return false
        }

        routingGeneration &+= 1
        isSavingRouting = true
        defer { isSavingRouting = false }

        let body: Data
        do {
            body = try JSONEncoder().encode(next)
        } catch {
            setCommandError("Failed to encode routing rules: \(error.localizedDescription)")
            return false
        }

        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 12
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = body

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                setCommandError("Failed to save routing rules: invalid server response.")
                return false
            }

            if http.statusCode == 200 {
                if let decoded = try? JSONDecoder().decode(RoutingConfig.self, from: data) {
                    routingConfig = decoded
                } else {
                    routingConfig = next
                }
                hasLoadedRouting = true
                clearError()
                showToast("Routing rules saved")
                await loadAvailableModels()
                return true
            }

            let detail = Self.parseRoutingErrorMessage(from: data)
            if http.statusCode == 400, let detail {
                setCommandError(detail)
            } else if let detail {
                setCommandError("Failed to save routing rules (HTTP \(http.statusCode)): \(detail)")
            } else {
                setCommandError("Failed to save routing rules (HTTP \(http.statusCode)).")
            }
            return false
        } catch {
            setCommandError("Failed to save routing rules: \(error.localizedDescription)")
            return false
        }
    }

    private static func parseRoutingErrorMessage(from data: Data) -> String? {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        if let err = json["error"] as? [String: Any],
           let msg = err["message"] as? String {
            let trimmed = msg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let msg = json["error"] as? String {
            let trimmed = msg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let msg = json["message"] as? String {
            let trimmed = msg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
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

    static func isOwnedDataDir(_ standardizedPath: String) -> Bool {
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

    func readPlistDictionary() -> [String: Any]? {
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

    func writeUpdatedPlist(_ mutate: (inout [String: Any]) -> Void) throws {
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

    func writeRawPlistData(_ xmlData: Data) throws {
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

    // MARK: - Logs & Clipboard

    func copyBaseURL() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(openAIBaseURL, forType: .string)
        showToast("Copied ✓")
    }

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
}
