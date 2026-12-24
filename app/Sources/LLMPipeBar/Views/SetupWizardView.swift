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

    private var activeOverlayError: String? {
        switch step {
        case .configure:
            return step1Error
        case .connect:
            return installError ?? controller.errorMessage
        case .ready:
            return controller.errorMessage
        }
    }

    private var overlayStateKey: String {
        "\(controller.toastMessage ?? "")|\(activeOverlayError ?? "")"
    }

    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .bottomTrailing) {
                VStack(spacing: 0) {
                    stepDots
                        .padding(.top, 20)
                        .padding(.bottom, 14)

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
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                floatingOverlayStack
            }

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

    // MARK: - Floating Overlay (Zero Layout Shift)

    private var floatingOverlayStack: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if let toast = controller.toastMessage {
                HStack(spacing: 7) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(.green)
                    Text(toast)
                        .font(.caption.weight(.medium))
                        .foregroundColor(.primary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .stroke(Color.green.opacity(0.30), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if let error = activeOverlayError {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(.orange)
                        .padding(.top, 1)
                    Text(error)
                        .font(.caption)
                        .foregroundColor(.primary)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                    Button {
                        step1Error = nil
                        installError = nil
                        controller.clearError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(.secondary)
                            .padding(2)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: 380, alignment: .leading)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color.orange.opacity(0.35), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.14), radius: 12, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .padding(.trailing, 16)
        .padding(.bottom, 14)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: overlayStateKey)
    }

    // MARK: - Step Indicator

    private var stepDots: some View {
        HStack(spacing: 8) {
            ForEach(Step.allCases, id: \.rawValue) { item in
                Circle()
                    .fill(item == step ? Color.accentColor : Color.primary.opacity(0.16))
                    .frame(width: 7, height: 7)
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
                    Text("Claude is optional; installed Codex and Agy CLIs are auto-detected.")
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
                detectedProviderRow(
                    title: "Codex",
                    cliName: "codex",
                    found: detectedCLIs.codex
                )
                detectedProviderRow(
                    title: "Agy",
                    cliName: "agy",
                    found: detectedCLIs.agy
                )

                if !hasAnyDetectedCLI {
                    Text("No CLIs detected — you can connect them later from the Providers tab.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .padding(.top, 2)
                }
            }
            .wizardCard()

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
                        .monospacedDigit()
                        .onChange(of: portText) { _ in
                            step1Error = nil
                        }
                }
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

    private func detectedProviderRow(
        title: String,
        cliName: String,
        found: Bool
    ) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: found ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 13))
                    .foregroundColor(found ? .green : .secondary.opacity(0.45))
                    .frame(width: 16, alignment: .center)
                Text(title)
                    .font(.callout.weight(.medium))
                Text("\(cliName) CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)
                if found {
                    Text("· Auto-detected")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
            }

            Spacer()

            foundBadge(found: found)
        }
    }

    // MARK: - Step 2: Connect Detected Backends

    private var connectableBackends: [BackendProvider] {
        var list: [BackendProvider] = []
        if selectClaude { list.append(.claude) }
        if detectedCLIs.codex { list.append(.codex) }
        if detectedCLIs.agy { list.append(.agy) }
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

            if connectableBackends.isEmpty {
                Text("No providers to connect. You can start the gateway now and connect providers later.")
                    .font(.callout)
                    .foregroundColor(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .wizardCard()
            } else {
                VStack(spacing: 12) {
                    ForEach(connectableBackends) { backend in
                        connectCard(for: backend)
                    }
                }
            }

            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private func connectCard(for backend: BackendProvider) -> some View {
        switch backend {
        case .claude:
            VStack(alignment: .leading, spacing: 9) {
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
            .wizardCard(padding: 13)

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
            .wizardCard(padding: 13)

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
            .wizardCard(padding: 13)
        }
    }

    private func connectedBadge(_ label: String) -> some View {
        Text(label)
            .font(.caption2.weight(.medium))
            .foregroundColor(.green)
            .padding(.horizontal, 7.5)
            .padding(.vertical, 2.5)
            .background(Color.green.opacity(0.13))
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

            Button {
                copyBaseURL()
            } label: {
                HStack(spacing: 10) {
                    Text(verbatim: "http://127.0.0.1:\(controller.activePort)/v1")
                        .font(.system(.callout, design: .monospaced))
                        .monospacedDigit()
                        .foregroundColor(.primary)
                        .lineLimit(1)

                    HStack(spacing: 4) {
                        Image(systemName: copiedURL ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11, weight: .medium))
                        Text(copiedURL ? "Copied" : "Copy")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundColor(copiedURL ? .green : .secondary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.primary.opacity(0.04))
                .overlay(
                    Capsule()
                        .stroke(
                            copiedURL ? Color.green.opacity(0.35) : Color.primary.opacity(0.08),
                            lineWidth: 0.5
                        )
                )
                .clipShape(Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 7) {
                Text("GOOD TO KNOW")
                    .font(.system(size: 10.5, weight: .semibold))
                    .tracking(0.5)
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
            .wizardCard(padding: 13)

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
                .monospacedDigit()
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
            .foregroundColor(found ? .green : .secondary.opacity(0.75))
            .padding(.horizontal, 7.5)
            .padding(.vertical, 2.5)
            .background((found ? Color.green : Color.primary).opacity(found ? 0.13 : 0.05))
            .clipShape(Capsule())
    }

    private func scanCLIs(autoSelectAllFound: Bool) {
        let previous = detectedCLIs
        let detected = GatewayController.detectInstalledCLIs()
        detectedCLIs = detected

        if autoSelectAllFound {
            selectClaude = detected.claude
        } else {
            if !detected.claude { selectClaude = false } else if !previous.claude { selectClaude = true }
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
        controller.copyBaseURL()
        copiedResetTask?.cancel()
        withAnimation(.easeInOut(duration: 0.15)) {
            copiedURL = true
        }
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.6))
            if !Task.isCancelled {
                withAnimation(.easeInOut(duration: 0.2)) {
                    copiedURL = false
                }
            }
        }
    }
}

private extension View {
    func wizardCard(padding: CGFloat = 14) -> some View {
        self
            .padding(padding)
            .background(Color.primary.opacity(0.03))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
