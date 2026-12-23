import AppKit
import SwiftUI

struct SetupWizardView: View {
    @ObservedObject var controller: GatewayController
    var onComplete: (() -> Void)?

    @Environment(\.dismiss) private var dismiss

    private enum Step: Int, CaseIterable {
        case configure = 0
        case connect = 1
        case ready = 2
    }

    @State private var step: Step = .configure
    @State private var dataDir: String = ""
    @State private var portText: String = String(GatewayConfig.defaultPort)
    @State private var claudeToken: String = ""

    @State private var detectedCLIs: (claude: Bool, codex: Bool, agy: Bool) = (false, false, false)
    @State private var selectClaude: Bool = false
    @State private var selectCodex: Bool = false
    @State private var selectAgy: Bool = false
    @State private var codexSignedIn: Bool = false
    @State private var agySignedIn: Bool = false

    @State private var step1Error: String?
    @State private var installError: String?
    @State private var isInstalling: Bool = false
    @State private var copiedURL: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?

    private static let labelWidth: CGFloat = 80

    private var hasAnyDetectedCLI: Bool {
        detectedCLIs.claude || detectedCLIs.codex || detectedCLIs.agy
    }

    private var effectiveDataDirPath: String {
        let trimmed = dataDir.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return "\(NSHomeDirectory())/.llmpipe"
        }
        return ((trimmed as NSString).expandingTildeInPath as NSString).standardizingPath
    }

    private var displayDataDir: String {
        let path = effectiveDataDirPath
        let home = (NSHomeDirectory() as NSString).standardizingPath
        if path == home {
            return "~"
        }
        if path.hasPrefix(home + "/") {
            return "~" + path.dropFirst(home.count)
        }
        return path
    }

    private var isExternalVolume: Bool {
        effectiveDataDirPath.hasPrefix("/Volumes/")
    }

    var body: some View {
        VStack(spacing: 0) {
            stepDots
                .padding(.top, 18)
                .padding(.bottom, 12)

            Group {
                switch step {
                case .configure:
                    configureStep
                case .connect:
                    connectStep
                case .ready:
                    readyStep
                }
            }
            .frame(maxWidth: 520, maxHeight: .infinity)
            .padding(.horizontal, 28)

            Divider()

            footerBar
                .padding(.horizontal, 24)
                .padding(.vertical, 12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear {
            dataDir = controller.config.llmpipeHome
            portText = String(controller.config.port)
            scanCLIs(autoSelectAllFound: true)
            refreshProviderStates()
            NSApp.activate(ignoringOtherApps: true)
        }
        .onChange(of: step) { nextStep in
            if nextStep == .connect {
                refreshProviderStates()
            }
        }
        .onChange(of: controller.codexSignedIn) { signedIn in
            if signedIn {
                codexSignedIn = true
            }
        }
        .onChange(of: controller.agySignedIn) { signedIn in
            if signedIn {
                agySignedIn = true
            }
        }
        .onDisappear {
            copiedResetTask?.cancel()
        }
    }

    // MARK: - Step Indicator

    private var stepDots: some View {
        HStack(spacing: 8) {
            ForEach(Step.allCases, id: \.rawValue) { item in
                Circle()
                    .fill(item == step ? Color.accentColor : Color.secondary.opacity(0.28))
                    .frame(width: 8, height: 8)
            }
        }
    }

    // MARK: - Step 1: Detect & Choose

    private var configureStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 44, height: 44)

                VStack(alignment: .leading, spacing: 2) {
                    Text("Set up LLMPipe")
                        .font(.title2.weight(.semibold))
                    Text("Choose which local CLI providers to connect.")
                        .font(.callout)
                        .foregroundColor(.secondary)
                }

                Spacer()

                Button("Re-scan") {
                    scanCLIs(autoSelectAllFound: false)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }

            VStack(alignment: .leading, spacing: 10) {
                backendChoiceRow(
                    title: "Claude",
                    cliName: "claude",
                    found: detectedCLIs.claude,
                    isSelected: $selectClaude
                )
                backendChoiceRow(
                    title: "Codex",
                    cliName: "codex",
                    found: detectedCLIs.codex,
                    isSelected: $selectCodex
                )
                backendChoiceRow(
                    title: "Agy",
                    cliName: "agy",
                    found: detectedCLIs.agy,
                    isSelected: $selectAgy
                )

                if !hasAnyDetectedCLI {
                    Text("No CLIs detected — you can connect them later from the Providers tab.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .padding(.top, 2)
                }
            }
            .padding(14)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
            )
            .cornerRadius(10)

            VStack(spacing: 10) {
                HStack(spacing: 10) {
                    Text("Data Dir")
                        .font(.callout)
                        .foregroundColor(.secondary)
                        .frame(width: Self.labelWidth, alignment: .leading)

                    TextField("~/.llmpipe", text: $dataDir)
                        .textFieldStyle(.roundedBorder)
                        .onChange(of: dataDir) { _ in
                            step1Error = nil
                        }

                    Button("Choose…") {
                        controller.chooseDataDir(initialPath: dataDir) { chosen in
                            dataDir = chosen
                            step1Error = nil
                        }
                    }
                    .buttonStyle(.bordered)
                }

                HStack(spacing: 10) {
                    Text("Port")
                        .font(.callout)
                        .foregroundColor(.secondary)
                        .frame(width: Self.labelWidth, alignment: .leading)

                    TextField("42069", text: $portText)
                        .textFieldStyle(.roundedBorder)
                        .onChange(of: portText) { _ in
                            step1Error = nil
                        }
                }
            }

            if let step1Error {
                inlineErrorView(step1Error)
            }

            Spacer(minLength: 0)
        }
    }

    private func backendChoiceRow(
        title: String,
        cliName: String,
        found: Bool,
        isSelected: Binding<Bool>
    ) -> some View {
        HStack(spacing: 8) {
            Toggle(isOn: isSelected) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.callout.weight(.medium))
                    Text("\(cliName) CLI")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
            }
            .toggleStyle(.checkbox)
            .disabled(!found)

            Spacer()

            foundBadge(found: found)
        }
    }

    // MARK: - Step 2: Connect Selected Backends

    private var selectedBackends: [BackendProvider] {
        var list: [BackendProvider] = []
        if selectClaude { list.append(.claude) }
        if selectCodex { list.append(.codex) }
        if selectAgy { list.append(.agy) }
        return list
    }

    private var connectStep: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Connect Providers")
                    .font(.title3.weight(.semibold))
                Text("Sign in directly in your browser or paste your Claude token.")
                    .font(.callout)
                    .foregroundColor(.secondary)
            }

            if let toast = controller.toastMessage {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundColor(.green)
                    Text(toast)
                        .font(.callout.weight(.medium))
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.green.opacity(0.14))
                .cornerRadius(8)
            }

            if selectedBackends.isEmpty {
                Text("No providers selected. You can start the gateway now and connect providers later.")
                    .font(.callout)
                    .foregroundColor(.secondary)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(nsColor: .controlBackgroundColor))
                    .cornerRadius(10)
            } else {
                VStack(spacing: 12) {
                    ForEach(selectedBackends) { backend in
                        connectCard(for: backend)
                    }
                }
            }

            if let error = installError ?? controller.errorMessage {
                inlineErrorView(error)
            }

            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private func connectCard(for backend: BackendProvider) -> some View {
        switch backend {
        case .claude:
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text("Claude")
                        .font(.callout.weight(.semibold))

                    if !claudeToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        connectedBadge("Token pasted ✓")
                    }

                    Spacer()

                    Button("Copy Command") {
                        controller.copyClaudeSetupCommand()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button("Get Token") {
                        controller.openClaudeSetupInTerminal()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                SecureField("Paste CLAUDE_CODE_OAUTH_TOKEN", text: $claudeToken)
                    .textFieldStyle(.roundedBorder)
                    .onChange(of: claudeToken) { _ in
                        installError = nil
                    }
            }
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
            )
            .cornerRadius(10)

        case .codex:
            HStack(spacing: 10) {
                Text("Codex")
                    .font(.callout.weight(.semibold))

                if codexSignedIn {
                    connectedBadge("Connected ✓")
                }

                Spacer()

                if controller.signingInProvider == .codex {
                    ProgressView()
                        .controlSize(.small)
                    Text("Waiting for browser sign-in…")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    Button("Cancel") {
                        controller.cancelSignIn()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else {
                    Button(codexSignedIn ? "Re-sign in" : "Sign in in Browser") {
                        Task {
                            await controller.signInCodex(dataDir: dataDir)
                            codexSignedIn = controller.codexSignedIn || GatewayController.isCodexSignedIn(dataDir: dataDir)
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.signingInProvider != nil)
                }
            }
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
            )
            .cornerRadius(10)

        case .agy:
            HStack(spacing: 10) {
                Text("Agy")
                    .font(.callout.weight(.semibold))

                if agySignedIn {
                    connectedBadge("Connected ✓")
                }

                Spacer()

                if controller.signingInProvider == .agy {
                    ProgressView()
                        .controlSize(.small)
                    Text("Waiting for browser sign-in…")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    Button("Cancel") {
                        controller.cancelSignIn()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else {
                    Button(agySignedIn ? "Re-sign in" : "Sign in in Browser") {
                        Task {
                            await controller.signInAgy()
                            agySignedIn = controller.agySignedIn
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.signingInProvider != nil)
                }
            }
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
            )
            .cornerRadius(10)
        }
    }

    private func connectedBadge(_ label: String) -> some View {
        Text(label)
            .font(.caption2.weight(.medium))
            .foregroundColor(.green)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Color.green.opacity(0.14))
            .clipShape(Capsule())
    }

    // MARK: - Step 3: Ready & Good to Know

    private var readyStep: some View {
        VStack(spacing: 14) {
            VStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 36))
                    .foregroundColor(.green)

                Text("LLMPipe is ready")
                    .font(.title2.weight(.semibold))
            }

            HStack(spacing: 8) {
                Text(verbatim: "http://127.0.0.1:\(controller.activePort)/v1")
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .lineLimit(1)

                Button(copiedURL ? "Copied ✓" : "Copy") {
                    copyBaseURL()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(Color.secondary.opacity(0.1))
            .clipShape(Capsule())

            VStack(alignment: .leading, spacing: 7) {
                Text("Good to know")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(.secondary)

                noteRow(
                    symbol: "lock.shield",
                    text: "127.0.0.1 only — stays local for personal subscription use; do not expose publicly."
                )
                noteRow(
                    symbol: "bell",
                    text: "Uses your own 5h / weekly subscription limits; alerts fire at 20% and 5%."
                )
                noteRow(
                    symbol: "folder",
                    text: "State stays isolated in \(displayDataDir) (never touches ~/.claude or ~/.codex); Agy uses --project llmpipe."
                )
                if isExternalVolume {
                    noteRow(
                        symbol: "externaldrive",
                        text: "Stop LLMPipe before ejecting your external drive."
                    )
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
            )
            .cornerRadius(10)

            Toggle("Launch App at Login", isOn: Binding(
                get: { controller.launchBarAtLogin },
                set: { controller.setLaunchBarAtLogin($0) }
            ))
            .toggleStyle(.switch)
            .controlSize(.small)
            .disabled(!controller.canManageLoginItem)

            Spacer(minLength: 0)
        }
    }

    private func noteRow(symbol: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: symbol)
                .font(.caption)
                .foregroundColor(.secondary)
                .frame(width: 14, alignment: .center)
                .padding(.top, 2)
            Text(text)
                .font(.caption)
                .foregroundColor(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - Footer

    private var footerBar: some View {
        HStack(spacing: 10) {
            if step == .connect {
                Button("Back") {
                    controller.cancelSignIn()
                    installError = nil
                    controller.clearError()
                    step = .configure
                }
                .buttonStyle(.bordered)
                .disabled(isInstalling)
            }

            Spacer()

            switch step {
            case .configure:
                Button("Continue") {
                    advanceFromConfigure()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)

            case .connect:
                if isInstalling {
                    ProgressView()
                        .controlSize(.small)
                }

                Button("Connect & Start") {
                    runInstall()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(
                    isInstalling
                        || controller.isBusy
                        || controller.signingInProvider != nil
                        || (selectClaude && claudeToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                )

            case .ready:
                Button("Done") {
                    if let onComplete {
                        onComplete()
                    } else {
                        dismiss()
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }
        }
    }

    // MARK: - Subviews & Actions

    private func foundBadge(found: Bool) -> some View {
        Text(found ? "Found" : "Not found")
            .font(.caption2.weight(.medium))
            .foregroundColor(found ? .green : .secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background((found ? Color.green : Color.secondary).opacity(0.14))
            .clipShape(Capsule())
    }

    private func inlineErrorView(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundColor(.orange)
                .font(.callout)
                .padding(.top, 1)
            Text(message)
                .font(.caption)
                .foregroundColor(.primary)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.orange.opacity(0.14))
        .cornerRadius(8)
    }

    private func scanCLIs(autoSelectAllFound: Bool) {
        let previous = detectedCLIs
        let detected = GatewayController.detectInstalledCLIs()
        detectedCLIs = detected

        if autoSelectAllFound {
            selectClaude = detected.claude
            selectCodex = detected.codex
            selectAgy = detected.agy
        } else {
            if !detected.claude { selectClaude = false } else if !previous.claude { selectClaude = true }
            if !detected.codex { selectCodex = false } else if !previous.codex { selectCodex = true }
            if !detected.agy { selectAgy = false } else if !previous.agy { selectAgy = true }
        }
    }

    private func refreshProviderStates() {
        codexSignedIn = GatewayController.isCodexSignedIn(dataDir: dataDir)
        Task {
            let agyOK = await controller.checkAgySignedIn()
            agySignedIn = agyOK
        }
    }

    private func validatedPort() -> Int? {
        guard let port = Int(portText.trimmingCharacters(in: .whitespacesAndNewlines)),
              (1...65535).contains(port) else {
            return nil
        }
        return port
    }

    private func advanceFromConfigure() {
        guard validatedPort() != nil else {
            step1Error = "Port must be between 1 and 65535."
            return
        }
        switch GatewayController.validateDataDir(dataDir) {
        case .success(let resolved):
            dataDir = resolved
            step1Error = nil
            refreshProviderStates()
            step = .connect
        case .failure(let error):
            step1Error = error.message
        }
    }

    private func runInstall() {
        guard let port = validatedPort() else {
            installError = "Port must be between 1 and 65535."
            return
        }
        installError = nil
        isInstalling = true
        let token = selectClaude ? claudeToken : ""
        let enableClaude = selectClaude

        Task {
            let error = await controller.installHeadless(
                port: port,
                dataDir: dataDir,
                claudeToken: token,
                enableClaude: enableClaude
            )
            isInstalling = false
            if let error {
                installError = error
            } else {
                claudeToken = ""
                step = .ready
            }
        }
    }

    private func copyBaseURL() {
        let url = "http://127.0.0.1:\(controller.activePort)/v1"
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url, forType: .string)
        copiedResetTask?.cancel()
        copiedURL = true
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.6))
            if !Task.isCancelled {
                copiedURL = false
            }
        }
    }
}
