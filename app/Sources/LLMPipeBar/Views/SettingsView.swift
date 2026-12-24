import SwiftUI

struct SettingsView: View {
    @ObservedObject var controller: GatewayController

    private enum DestructiveAlert: Identifiable {
        case reset
        case uninstall

        var id: String {
            switch self {
            case .reset: return "reset"
            case .uninstall: return "uninstall"
            }
        }

        var title: String {
            switch self {
            case .reset: return "Reset Cache?"
            case .uninstall: return "Uninstall LLMPipe?"
            }
        }

        var message: String {
            switch self {
            case .reset:
                return "This clears transcripts, caches, and logs. Your provider logins stay intact."
            case .uninstall:
                return "This removes the LaunchAgent service, isolated state, and installed binary, then quits LLMPipe."
            }
        }

        var confirmLabel: String {
            switch self {
            case .reset: return "Reset Cache"
            case .uninstall: return "Uninstall"
            }
        }
    }

    @State private var portText: String = ""
    @State private var maxConcurrentText: String = ""
    @State private var timeoutText: String = ""
    @State private var llmpipeHomeText: String = ""
    @State private var tokenText: String = ""
    @State private var showToken: Bool = false
    @State private var activeAlert: DestructiveAlert?

    private static let settingsLabelWidth: CGFloat = 128

    private static func normalizedDataDir(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let path = trimmed.isEmpty
            ? "\(NSHomeDirectory())/.llmpipe"
            : (trimmed as NSString).expandingTildeInPath
        return (path as NSString).standardizingPath
    }

    private var hasUnsavedChanges: Bool {
        let saved = controller.savedConfig
        if portText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.port) { return true }
        if maxConcurrentText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.maxConcurrent) { return true }
        if timeoutText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.timeoutSecs) { return true }
        if Self.normalizedDataDir(llmpipeHomeText) != Self.normalizedDataDir(saved.llmpipeHome) { return true }
        if tokenText.trimmingCharacters(in: .whitespacesAndNewlines) != saved.token { return true }
        return false
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Settings")
                    .font(.title3.weight(.semibold))

                // Gateway Section
                VStack(alignment: .leading, spacing: 8) {
                    sectionHeader("GATEWAY")

                    VStack(alignment: .leading, spacing: 11) {
                        settingsNumericFieldRow(label: "Port", text: $portText, placeholder: "42069")
                        settingsNumericFieldRow(label: "Concurrency (1–64)", text: $maxConcurrentText, placeholder: "4")
                        settingsNumericFieldRow(label: "Timeout (s)", text: $timeoutText, placeholder: "600")

                        HStack(spacing: 10) {
                            Text("Data Dir")
                                .font(.callout)
                                .foregroundColor(.secondary)
                                .frame(width: Self.settingsLabelWidth, alignment: .leading)

                            TextField("~/.llmpipe", text: $llmpipeHomeText)
                                .textFieldStyle(.roundedBorder)

                            Button("Choose…") {
                                controller.chooseDataDir(initialPath: llmpipeHomeText) { chosen in
                                    llmpipeHomeText = chosen
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        HStack(spacing: 10) {
                            Text("Bearer Token")
                                .font(.callout)
                                .foregroundColor(.secondary)
                                .frame(width: Self.settingsLabelWidth, alignment: .leading)

                            Group {
                                if showToken {
                                    TextField("Optional Bearer token", text: $tokenText)
                                } else {
                                    SecureField("Optional Bearer token", text: $tokenText)
                                }
                            }
                            .textFieldStyle(.roundedBorder)

                            Button {
                                showToken.toggle()
                            } label: {
                                Image(systemName: showToken ? "eye.slash" : "eye")
                                    .foregroundColor(.secondary)
                            }
                            .buttonStyle(.borderless)
                            .help(showToken ? "Hide token" : "Show token")
                        }

                        HStack {
                            Spacer()
                            Button("Save & Restart") {
                                saveSettings()
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(!hasUnsavedChanges || !controller.isInstalled || controller.isBusy)
                        }
                        .padding(.top, 4)
                    }
                    .calmCard()
                }

                // Behavior Section
                VStack(alignment: .leading, spacing: 8) {
                    sectionHeader("BEHAVIOR")

                    VStack(alignment: .leading, spacing: 10) {
                        Toggle("Start Gateway at Login", isOn: Binding(
                            get: { controller.config.runAtLoad },
                            set: { controller.setRunAtLoad($0) }
                        ))
                        .disabled(!controller.isInstalled || controller.isBusy)

                        Divider().opacity(0.45)

                        Toggle("Launch App at Login", isOn: Binding(
                            get: { controller.launchBarAtLogin },
                            set: { controller.setLaunchBarAtLogin($0) }
                        ))
                        .disabled(!controller.canManageLoginItem)

                        Divider().opacity(0.45)

                        Toggle("Low Quota Alerts", isOn: Binding(
                            get: { controller.lowQuotaAlertsEnabled },
                            set: { controller.setLowQuotaAlertsEnabled($0) }
                        ))
                    }
                    .calmCard()
                }

                // Maintenance Section
                VStack(alignment: .leading, spacing: 8) {
                    sectionHeader("MAINTENANCE")

                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Reset or Remove")
                                .font(.callout.weight(.medium))
                            Text("Clear caches or remove LLMPipe completely.")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }

                        Spacer()

                        Button("Reset Cache") {
                            activeAlert = .reset
                        }
                        .buttonStyle(.bordered)
                        .disabled(!controller.isInstalled || controller.isBusy)

                        Button("Uninstall") {
                            activeAlert = .uninstall
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .disabled(controller.isBusy)
                    }
                    .calmCard()
                }
            }
            .padding(22)
        }
        .onAppear {
            controller.loadConfig()
            syncDraftFromConfig()
        }
        .alert(item: $activeAlert) { alert in
            switch alert {
            case .reset:
                return Alert(
                    title: Text(alert.title),
                    message: Text(alert.message),
                    primaryButton: .destructive(Text(alert.confirmLabel)) {
                        Task { await controller.resetGateway() }
                    },
                    secondaryButton: .cancel()
                )
            case .uninstall:
                return Alert(
                    title: Text(alert.title),
                    message: Text(alert.message),
                    primaryButton: .destructive(Text(alert.confirmLabel)) {
                        Task { await controller.uninstallGateway() }
                    },
                    secondaryButton: .cancel()
                )
            }
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.5)
            .foregroundColor(.secondary)
    }

    private func settingsNumericFieldRow(label: String, text: Binding<String>, placeholder: String) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.callout)
                .foregroundColor(.secondary)
                .frame(width: Self.settingsLabelWidth, alignment: .leading)
            TextField(placeholder, text: text)
                .textFieldStyle(.roundedBorder)
                .monospacedDigit()
        }
    }

    private func syncDraftFromConfig() {
        let cfg = controller.savedConfig
        portText = String(cfg.port)
        maxConcurrentText = String(cfg.maxConcurrent)
        timeoutText = String(cfg.timeoutSecs)
        llmpipeHomeText = cfg.llmpipeHome
        tokenText = cfg.token
    }

    private func saveSettings() {
        guard let port = Int(portText.trimmingCharacters(in: .whitespaces)), (1...65535).contains(port) else {
            controller.setCommandError("Port must be an integer between 1 and 65535.")
            return
        }
        guard let maxConc = Int(maxConcurrentText.trimmingCharacters(in: .whitespaces)),
              GatewayConfig.maxConcurrentRange.contains(maxConc) else {
            controller.setCommandError("Concurrency must be between \(GatewayConfig.maxConcurrentRange.lowerBound) and \(GatewayConfig.maxConcurrentRange.upperBound).")
            return
        }
        guard let timeout = Int(timeoutText.trimmingCharacters(in: .whitespaces)), timeout >= 1 else {
            controller.setCommandError("Timeout must be at least 1 second.")
            return
        }

        var updated = controller.savedConfig
        updated.port = port
        updated.maxConcurrent = maxConc
        updated.timeoutSecs = timeout
        updated.llmpipeHome = llmpipeHomeText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.token = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)

        Task {
            let ok = await controller.saveConfigAndRestart(updated)
            if ok {
                syncDraftFromConfig()
            }
        }
    }
}
