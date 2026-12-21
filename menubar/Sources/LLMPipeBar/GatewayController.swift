import AppKit
import Foundation
import ServiceManagement

@MainActor
final class GatewayController: ObservableObject {
    @Published var connectionState: ConnectionState = .stopped
    @Published var config: GatewayConfig = GatewayConfig()
    @Published var isBusy: Bool = false
    @Published var busyMessage: String?
    @Published var errorMessage: String?
    @Published var toastMessage: String?
    @Published var lastUpdated: Date?
    @Published var launchBarAtLogin: Bool = false
    @Published var canManageLoginItem: Bool = false

    private let plistPath: String
    private let logPath: String
    private let session: URLSession
    private var pollTask: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?

    init() {
        let home = NSHomeDirectory()
        self.plistPath = "\(home)/Library/LaunchAgents/dev.llmpipe.gateway.plist"
        self.logPath = "\(home)/.llmpipe/llmpipe.log"

        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.timeoutIntervalForRequest = 3
        sessionConfig.timeoutIntervalForResource = 5
        self.session = URLSession(configuration: sessionConfig)

        self.canManageLoginItem = Bundle.main.bundleURL.pathExtension == "app"
        reloadLoginItemStatus()
        loadConfig()
        startPolling()
    }

    deinit {
        pollTask?.cancel()
        toastTask?.cancel()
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

    var activePort: Int {
        currentStatus?.port ?? config.port
    }

    var openAIBaseURL: String {
        "http://127.0.0.1:\(activePort)/v1"
    }

    // MARK: - Polling & Status

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            guard let self else { return }
            await self.refreshStatus()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { break }
                await self.refreshStatus()
            }
        }
    }

    func refreshNow() {
        Task {
            await refreshStatus()
        }
    }

    func refreshStatus() async {
        loadConfig()
        reloadLoginItemStatus()

        guard isInstalled else {
            connectionState = .notInstalled
            lastUpdated = Date()
            return
        }

        guard let url = config.statusURL else {
            connectionState = .stopped
            lastUpdated = Date()
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 3
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                connectionState = .stopped
                lastUpdated = Date()
                return
            }

            if http.statusCode == 200 {
                let status = try GatewayStatus.parse(from: data)
                connectionState = .running(status)
                errorMessage = nil
            } else if http.statusCode == 401 || http.statusCode == 403 {
                connectionState = .unauthorized
                errorMessage = "Gateway rejected Bearer token (HTTP \(http.statusCode))."
            } else {
                connectionState = .stopped
            }
        } catch {
            connectionState = .stopped
        }
        lastUpdated = Date()
    }

    // MARK: - Plist Load & Save

    func loadConfig() {
        guard let dict = readPlistDictionary() else {
            config = GatewayConfig()
            return
        }

        let env = dict["EnvironmentVariables"] as? [String: String] ?? [:]
        var loaded = GatewayConfig()

        if let p = env["LLMPIPE_PORT"].flatMap(Int.init), (1...65535).contains(p) {
            loaded.port = p
        }
        if let m = env["LLMPIPE_MAX_CONCURRENT"].flatMap(Int.init), m > 0 {
            loaded.maxConcurrent = m
        }
        if let model = env["LLMPIPE_MODEL"], !model.isEmpty {
            loaded.model = model
        }
        if let t = env["LLMPIPE_TIMEOUT_SECS"].flatMap(Int.init), t > 0 {
            loaded.timeoutSecs = t
        }
        loaded.codexHome = env["LLMPIPE_CODEX_HOME"] ?? ""
        loaded.agyProject = env["LLMPIPE_AGY_PROJECT"] ?? ""
        loaded.token = env["LLMPIPE_TOKEN"] ?? ""
        loaded.runAtLoad = (dict["RunAtLoad"] as? Bool) ?? true
        loaded.hasClaudeOAuthToken = !(env["CLAUDE_CODE_OAUTH_TOKEN"] ?? "").isEmpty

        config = loaded
    }

    /// Saves updated settings into `dev.llmpipe.gateway.plist`, preserving
    /// `CLAUDE_CODE_OAUTH_TOKEN`, `PATH`, and all other unmanaged keys untouched,
    /// while maintaining `0600` file permissions atomically.
    func saveConfigAndRestart(_ updated: GatewayConfig) async {
        guard (1...65535).contains(updated.port) else {
            errorMessage = "Port must be between 1 and 65535."
            return
        }
        guard updated.maxConcurrent >= 1 else {
            errorMessage = "Max concurrent must be at least 1."
            return
        }
        guard updated.timeoutSecs >= 1 else {
            errorMessage = "Timeout must be at least 1 second."
            return
        }

        do {
            try writeUpdatedPlist { dict in
                var env = dict["EnvironmentVariables"] as? [String: String] ?? [:]
                env["LLMPIPE_PORT"] = String(updated.port)
                env["LLMPIPE_MAX_CONCURRENT"] = String(updated.maxConcurrent)
                env["LLMPIPE_TIMEOUT_SECS"] = String(updated.timeoutSecs)

                Self.setOrRemove(&env, key: "LLMPIPE_MODEL", value: updated.model)
                Self.setOrRemove(&env, key: "LLMPIPE_CODEX_HOME", value: updated.codexHome)
                Self.setOrRemove(&env, key: "LLMPIPE_AGY_PROJECT", value: updated.agyProject)
                Self.setOrRemove(&env, key: "LLMPIPE_TOKEN", value: updated.token)

                dict["EnvironmentVariables"] = env
                dict["RunAtLoad"] = updated.runAtLoad
            }
            config = updated
            errorMessage = nil
        } catch {
            errorMessage = "Failed to save plist: \(error.localizedDescription)"
            return
        }

        await restartGateway()
        if errorMessage == nil {
            showToast("Settings saved and gateway restarted")
        }
    }

    func setRunAtLoad(_ enabled: Bool) {
        guard isInstalled else { return }
        do {
            try writeUpdatedPlist { dict in
                dict["RunAtLoad"] = enabled
            }
            config.runAtLoad = enabled
            errorMessage = nil
            showToast(enabled ? "Gateway will launch at login" : "Gateway login launch disabled")
        } catch {
            errorMessage = "Failed to update RunAtLoad: \(error.localizedDescription)"
        }
    }

    private static func setOrRemove(_ env: inout [String: String], key: String, value: String) {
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
            errorMessage = "Login item requires running from LLMPipeBar.app bundle."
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
            errorMessage = nil
            showToast(launchBarAtLogin ? "Menu bar app will launch at login" : "Menu bar app login launch disabled")
        } catch {
            reloadLoginItemStatus()
            errorMessage = "Login item error: \(error.localizedDescription)"
        }
    }

    // MARK: - Daemon Actions

    func startGateway() async {
        await runLLMPipeSubcommand("start", busyLabel: "Starting gateway...")
    }

    func stopGateway() async {
        await runLLMPipeSubcommand("stop", busyLabel: "Stopping gateway...")
    }

    func restartGateway() async {
        await runLLMPipeSubcommand("restart", busyLabel: "Restarting gateway...")
    }

    func resetGateway() async {
        await runLLMPipeSubcommand("reset", busyLabel: "Resetting caches...")
        if errorMessage == nil {
            showToast("Caches and logs cleared")
        }
    }

    func uninstallGateway() async {
        isBusy = true
        busyMessage = "Uninstalling llmpipe..."
        errorMessage = nil

        let result: CommandResult
        if let ctlPath = findLLMPipeCtl() {
            result = await Self.runProcess(executable: "/bin/bash", arguments: [ctlPath, "uninstall"])
        } else if let binPath = findLLMPipeBinary() {
            result = await Self.runProcess(executable: binPath, arguments: ["uninstall"])
        } else {
            isBusy = false
            busyMessage = nil
            errorMessage = "Could not find llmpipectl or llmpipe binary."
            return
        }

        isBusy = false
        busyMessage = nil

        if result.exitCode == 0 {
            NSApplication.shared.terminate(nil)
        } else {
            let msg = result.combinedOutput.isEmpty ? "Uninstall failed (exit \(result.exitCode))." : result.combinedOutput
            errorMessage = msg
        }
    }

    private func runLLMPipeSubcommand(_ subcommand: String, busyLabel: String) async {
        guard let bin = findLLMPipeBinary() else {
            errorMessage = "Could not find llmpipe binary. Install llmpipe first."
            return
        }

        isBusy = true
        busyMessage = busyLabel
        errorMessage = nil

        let result = await Self.runProcess(executable: bin, arguments: [subcommand])

        isBusy = false
        busyMessage = nil

        if result.exitCode != 0 {
            let msg = result.combinedOutput.isEmpty ? "`llmpipe \(subcommand)` failed (exit \(result.exitCode))." : result.combinedOutput
            errorMessage = msg
        }

        // Give launchd a brief moment to bind or release the port before polling.
        try? await Task.sleep(for: .milliseconds(350))
        await refreshStatus()
    }

    // MARK: - Terminal & Utility Actions

    func installInTerminal() {
        if let ctlPath = findLLMPipeCtl() {
            let cmd = "\(Self.shellQuote(ctlPath)) install"
            launchInTerminal(command: cmd)
        } else {
            let cmd = "echo 'Run ./llmpipectl install from your llmpipe repository directory.'"
            launchInTerminal(command: cmd)
        }
    }

    func loginProvider(_ provider: BackendProvider) {
        let cmd: String
        switch provider {
        case .claude:
            cmd = "claude setup-token"
        case .codex:
            let codexHome = currentStatus?.codex.home ?? config.effectiveCodexHome
            cmd = "CODEX_HOME=\(Self.shellQuote(codexHome)) codex login"
        case .agy:
            cmd = "agy login"
        }
        launchInTerminal(command: cmd)
    }

    func copyBaseURL() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(openAIBaseURL, forType: .string)
        showToast("Copied \(openAIBaseURL)")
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

    /// Launches a command in Terminal.app via an ephemeral `0700` `.command` script,
    /// avoiding shell injection and AppleScript Automation TCC prompts.
    private func launchInTerminal(command: String) {
        let scriptURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("llmpipe-\(UUID().uuidString).command")
        let script = """
        #!/bin/bash
        trap 'rm -f "$0"' EXIT
        \(command)
        """

        let created = FileManager.default.createFile(
            atPath: scriptURL.path,
            contents: Data(script.utf8),
            attributes: [.posixPermissions: NSNumber(value: Int16(0o700))]
        )
        guard created else {
            errorMessage = "Could not create temporary Terminal script."
            return
        }

        Task.detached {
            _ = await Self.runProcess(executable: "/usr/bin/open", arguments: ["-a", "Terminal", scriptURL.path])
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

    // MARK: - Binary & Script Discovery

    private func findLLMPipeBinary() -> String? {
        let fm = FileManager.default

        if let dict = readPlistDictionary(),
           let args = dict["ProgramArguments"] as? [String],
           let first = args.first,
           fm.isExecutableFile(atPath: first) {
            return first
        }

        let home = NSHomeDirectory()
        var candidates = [
            "\(home)/.local/bin/llmpipe",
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

    private func findLLMPipeCtl() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []

        // Walk up from the running bundle/executable (e.g. repo/menubar/dist/LLMPipeBar.app).
        var dir = Bundle.main.bundleURL.deletingLastPathComponent()
        for _ in 0..<5 {
            candidates.append(dir.appendingPathComponent("llmpipectl").path)
            dir = dir.deletingLastPathComponent()
        }

        candidates.append("\(fm.currentDirectoryPath)/llmpipectl")
        candidates.append("\(NSHomeDirectory())/Workspace/llmpipe/llmpipectl")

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

    private nonisolated static func runProcess(executable: String, arguments: [String]) async -> CommandResult {
        await Task.detached(priority: .userInitiated) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = arguments

            // Ensure common user binary locations are in PATH for launchd/app-bundle runs.
            var env = ProcessInfo.processInfo.environment
            let home = NSHomeDirectory()
            let extraPath = "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
            env["PATH"] = env["PATH"].map { "\($0):\(extraPath)" } ?? extraPath
            process.environment = env

            let outPipe = Pipe()
            let errPipe = Pipe()
            process.standardOutput = outPipe
            process.standardError = errPipe

            return await withCheckedContinuation { continuation in
                process.terminationHandler = { proc in
                    let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                    let stdout = String(data: outData, encoding: .utf8) ?? ""
                    let stderr = String(data: errData, encoding: .utf8) ?? ""
                    continuation.resume(returning: CommandResult(
                        exitCode: proc.terminationStatus,
                        stdout: stdout,
                        stderr: stderr
                    ))
                }
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: CommandResult(
                        exitCode: -1,
                        stdout: "",
                        stderr: error.localizedDescription
                    ))
                }
            }
        }.value
    }
}
