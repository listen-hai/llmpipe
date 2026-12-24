import AppKit
import CryptoKit
import Darwin
import Foundation
import ServiceManagement

extension GatewayController {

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
        } else {
            let uid = Darwin.getuid()
            _ = await Self.runProcess(
                executable: "/bin/launchctl",
                arguments: ["bootout", "gui/\(uid)/dev.llmpipe.gateway"]
            )
            try? FileManager.default.removeItem(atPath: plistPath)
        }

        // Remove installed binary and any residual state only inside an owned data root.
        let fm = FileManager.default
        let home = NSHomeDirectory()
        try? fm.removeItem(atPath: installedBinPath)
        try? fm.removeItem(atPath: "\(home)/.gemini/config/agents/llmpipe.md")
        if case .success(let safeRoot) = Self.validateDataDir(effectiveRoot),
           !safeRoot.isEmpty,
           Self.isOwnedDataDir(safeRoot) {
            for item in [
                "claude",
                "codex",
                "cwd",
                "models-cache.json",
                "routing.json",
                "routing.json.bad",
                "llmpipe.log",
                "llmpipe.log.1",
                ".llmpipe-root",
                ".DS_Store",
            ] {
                try? fm.removeItem(atPath: "\(safeRoot)/\(item)")
            }
            if let contents = try? fm.contentsOfDirectory(atPath: safeRoot), contents.isEmpty {
                try? fm.removeItem(atPath: safeRoot)
            }
        }

        if canManageLoginItem && SMAppService.mainApp.status == .enabled {
            try? await SMAppService.mainApp.unregister()
        }

        if let bundleID = Bundle.main.bundleIdentifier, !bundleID.isEmpty {
            UserDefaults.standard.removePersistentDomain(forName: bundleID)
            UserDefaults.standard.synchronize()
            try? fm.removeItem(atPath: "\(home)/Library/Preferences/\(bundleID).plist")
        }

        isBusy = false
        busyMessage = nil
        NSApplication.shared.terminate(nil)
    }

    @discardableResult
    func runLLMPipeSubcommand(_ subcommand: String, busyLabel: String) async -> Bool {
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

    // MARK: - Headless Install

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

    // MARK: - Bundled Binary Sync & Discovery

    private func bundledLLMPipeURL() -> URL? {
        guard let url = Bundle.main.url(forResource: "llmpipe", withExtension: nil),
              FileManager.default.isExecutableFile(atPath: url.path) else {
            return nil
        }
        return url
    }

    /// Copies the bundled `llmpipe` binary atomically to `~/.local/bin/llmpipe` (`0755`)
    /// when `~/.local/bin/llmpipe` is missing, or when its SHA-256 digest differs and the
    /// installed binary is not newer than the bundled binary.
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
        guard bundledDigest != installedDigest else {
            return false
        }
        if let bundledMtime = (try? fm.attributesOfItem(atPath: bundledURL.path))?[.modificationDate] as? Date,
           let installedMtime = (try? fm.attributesOfItem(atPath: installedURL.path))?[.modificationDate] as? Date,
           installedMtime > bundledMtime {
            return false
        }
        return true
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
}
