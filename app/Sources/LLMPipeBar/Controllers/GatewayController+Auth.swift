import AppKit
import Darwin
import Foundation

extension GatewayController {

    // MARK: - CLI Detection & Provider Auth Status

    nonisolated static func enrichedSearchPaths(
        existingPath: String? = ProcessInfo.processInfo.environment["PATH"]
    ) -> [String] {
        let home = NSHomeDirectory()
        var dirs: [String] = []
        var seen: Set<String> = []

        func appendUnique(_ dir: String) {
            guard !dir.isEmpty, seen.insert(dir).inserted else { return }
            dirs.append(dir)
        }

        if let existingPath {
            for component in existingPath.split(separator: ":") {
                appendUnique(String(component))
            }
        }

        for dir in [
            "\(home)/.local/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/current/bin",
            "\(home)/.asdf/shims",
            "\(home)/.mise/shims",
        ] {
            appendUnique(dir)
        }

        if let nvmBin = newestNVMNodeBin(home: home) {
            appendUnique(nvmBin)
        }

        appendUnique("/usr/bin")
        appendUnique("/bin")

        return dirs
    }

    nonisolated static func enrichedPATH(
        existingPath: String? = ProcessInfo.processInfo.environment["PATH"]
    ) -> String {
        enrichedSearchPaths(existingPath: existingPath).joined(separator: ":")
    }

    private nonisolated static func newestNVMNodeBin(home: String) -> String? {
        let fm = FileManager.default
        let versionsDir = "\(home)/.nvm/versions/node"
        guard let entries = try? fm.contentsOfDirectory(atPath: versionsDir) else {
            return nil
        }

        func semverKey(_ name: String) -> (Int, Int, Int) {
            let trimmed = name.hasPrefix("v") ? String(name.dropFirst()) : name
            let parts = trimmed.split(separator: ".").compactMap { Int($0) }
            return (
                parts.count > 0 ? parts[0] : -1,
                parts.count > 1 ? parts[1] : -1,
                parts.count > 2 ? parts[2] : -1
            )
        }

        let sorted = entries.sorted { lhs, rhs in
            let lKey = semverKey(lhs)
            let rKey = semverKey(rhs)
            if lKey != rKey {
                return lKey > rKey
            }
            return lhs.localizedStandardCompare(rhs) == .orderedDescending
        }

        for entry in sorted {
            let binDir = "\(versionsDir)/\(entry)/bin"
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: binDir, isDirectory: &isDir), isDir.boolValue {
                return binDir
            }
        }
        return nil
    }

    nonisolated static func findExecutable(_ name: String) -> String? {
        let fm = FileManager.default
        for dir in enrichedSearchPaths() {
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

    // MARK: - In-App Sign-In & Provider Auth

    func signInCodex(dataDir: String? = nil) async {
        guard signingInProvider == nil else { return }
        guard let codexBin = Self.findExecutable("codex") else {
            setCommandError("Codex CLI (`codex`) not found. Install it first.")
            return
        }

        let rawDataDir = dataDir ?? config.llmpipeHome
        let root: String
        switch Self.validateDataDir(rawDataDir) {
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

        let codexHome: String
        if dataDir == nil, let statusHome = currentStatus?.codex.home, !statusHome.isEmpty {
            codexHome = statusHome
        } else {
            codexHome = "\(root)/codex"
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

    private func runSignInProcess(
        executable: String,
        arguments: [String],
        extraEnv: [String: String] = [:]
    ) async -> CommandResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = Self.enrichedPATH(existingPath: env["PATH"])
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

    /// Launches a command in Terminal.app via an ephemeral `0700` `.command` script,
    /// avoiding shell injection and AppleScript Automation TCC prompts.
    func launchInTerminal(command: String) {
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

    // MARK: - Process Runner & Shell Helpers

    nonisolated static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    struct CommandResult: Sendable {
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
    nonisolated static func runProcess(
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

        // Ensure common user binary and version-manager locations are in PATH for launchd/app-bundle runs.
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = Self.enrichedPATH(existingPath: env["PATH"])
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
