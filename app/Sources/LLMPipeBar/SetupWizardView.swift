import AppKit
import SwiftUI

struct SetupWizardView: View {
    @ObservedObject var controller: GatewayController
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

    @State private var step1Error: String?
    @State private var installError: String?
    @State private var isInstalling: Bool = false
    @State private var copiedURL: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?

    private static let labelWidth: CGFloat = 80

    var body: some View {
        VStack(spacing: 0) {
            stepDots
                .padding(.top, 16)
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
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, 28)

            Divider()

            footerBar
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
        }
        .frame(width: 440, height: 340)
        .onAppear {
            dataDir = controller.config.llmpipeHome
            portText = String(controller.config.port)
            detectedCLIs = GatewayController.detectInstalledCLIs()
            NSApp.activate(ignoringOtherApps: true)
        }
        .onChange(of: step) { nextStep in
            if nextStep == .connect {
                detectedCLIs = GatewayController.detectInstalledCLIs()
            }
        }
        .onDisappear {
            copiedResetTask?.cancel()
        }
    }

    // MARK: - Step Indicator

    private var stepDots: some View {
        HStack(spacing: 7) {
            ForEach(Step.allCases, id: \.rawValue) { item in
                Circle()
                    .fill(item == step ? Color.accentColor : Color.secondary.opacity(0.28))
                    .frame(width: 7, height: 7)
            }
        }
    }

    // MARK: - Step 1: Configure

    private var configureStep: some View {
        VStack(spacing: 18) {
            Spacer(minLength: 0)

            VStack(spacing: 10) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 48, height: 48)

                Text("Set up LLMPipe")
                    .font(.title3.weight(.semibold))
            }

            VStack(spacing: 10) {
                HStack(spacing: 8) {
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

                HStack(spacing: 8) {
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

    // MARK: - Step 2: Connect

    private var connectStep: some View {
        VStack(alignment: .leading, spacing: 12) {
            Spacer(minLength: 0)

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text("Claude")
                        .font(.callout.weight(.medium))
                    statusBadge(installed: detectedCLIs.claude)
                    Spacer()
                    Button("Get Token") {
                        controller.loginProvider(.claude)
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

            Divider()

            HStack(spacing: 8) {
                Text("Codex")
                    .font(.callout.weight(.medium))
                Text("Optional")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                statusBadge(installed: detectedCLIs.codex)
                Spacer()
                Button("Sign in") {
                    controller.loginProvider(.codex, dataDir: dataDir)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!detectedCLIs.codex)
            }

            Divider()

            HStack(spacing: 8) {
                Text("Agy")
                    .font(.callout.weight(.medium))
                Text("Optional")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                statusBadge(installed: detectedCLIs.agy)
                Spacer()
                Button("Sign in") {
                    controller.loginProvider(.agy)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!detectedCLIs.agy)
            }

            if let installError {
                inlineErrorView(installError)
            }

            Spacer(minLength: 0)
        }
    }

    // MARK: - Step 3: Ready

    private var readyStep: some View {
        VStack(spacing: 16) {
            Spacer(minLength: 0)

            VStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 36))
                    .foregroundColor(.green)

                Text("LLMPipe is running")
                    .font(.title3.weight(.semibold))
            }

            HStack(spacing: 8) {
                Text(verbatim: "http://127.0.0.1:\(controller.activePort)/v1")
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .lineLimit(1)

                Button(copiedURL ? "Copied" : "Copy") {
                    copyBaseURL()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color.secondary.opacity(0.1))
            .clipShape(Capsule())

            Toggle("Launch at Login", isOn: Binding(
                get: { controller.launchBarAtLogin },
                set: { controller.setLaunchBarAtLogin($0) }
            ))
            .toggleStyle(.switch)
            .disabled(!controller.canManageLoginItem)

            Spacer(minLength: 0)
        }
    }

    // MARK: - Footer

    private var footerBar: some View {
        HStack(spacing: 10) {
            if step == .connect {
                Button("Back") {
                    installError = nil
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

                Button("Install & Start") {
                    runInstall()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(
                    isInstalling
                        || controller.isBusy
                        || claudeToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )

            case .ready:
                Button("Done") {
                    dismiss()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }
        }
    }

    // MARK: - Subviews & Actions

    private func statusBadge(installed: Bool) -> some View {
        Text(installed ? "Installed" : "Not found")
            .font(.caption2.weight(.medium))
            .foregroundColor(installed ? .green : .secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background((installed ? Color.green : Color.secondary).opacity(0.14))
            .clipShape(Capsule())
    }

    private func inlineErrorView(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundColor(.orange)
                .font(.caption)
                .padding(.top, 1)
            Text(message)
                .font(.caption)
                .foregroundColor(.primary)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.orange.opacity(0.12))
        .cornerRadius(6)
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
        let token = claudeToken

        Task {
            let error = await controller.installHeadless(
                port: port,
                dataDir: dataDir,
                claudeToken: token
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
