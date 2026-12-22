import AppKit
import SwiftUI

struct MenuContentView: View {
    @ObservedObject var controller: GatewayController

    @State private var selectedTab: Tab = .overview
    @State private var pendingAction: PendingDestructiveAction?

    // Settings draft state
    @State private var portText: String = ""
    @State private var maxConcurrentText: String = ""
    @State private var modelText: String = ""
    @State private var timeoutText: String = ""
    @State private var llmpipeHomeText: String = ""
    @State private var codexHomeText: String = ""
    @State private var agyProjectText: String = ""
    @State private var tokenText: String = ""
    @State private var showToken: Bool = false

    private enum Tab: String, CaseIterable {
        case overview = "Overview"
        case settings = "Settings"
    }

    private enum PendingDestructiveAction {
        case reset
        case uninstall

        var title: String {
            switch self {
            case .reset: return "Reset Gateway Caches?"
            case .uninstall: return "Uninstall llmpipe?"
            }
        }

        var message: String {
            switch self {
            case .reset:
                return "Clears session transcripts, Codex rollouts, working dir, and truncates the log. Logins and configuration are preserved."
            case .uninstall:
                return "Unregisters the LaunchAgent, removes all llmpipe-owned state and binary, and quits LLMPipeBar."
            }
        }

        var confirmLabel: String {
            switch self {
            case .reset: return "Reset"
            case .uninstall: return "Uninstall & Quit"
            }
        }
    }

    var body: some View {
        ZStack {
            VStack(spacing: 10) {
                headerView

                Picker("", selection: $selectedTab) {
                    ForEach(Tab.allCases, id: \.self) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()

                statusBanners

                if selectedTab == .overview {
                    overviewTab
                } else {
                    settingsTab
                }

                Divider()
                footerView
            }
            .padding(12)
            .frame(width: 344)

            if let action = pendingAction {
                confirmationOverlay(for: action)
            }
        }
        .onAppear {
            syncDraftFromConfig()
            controller.refreshNow()
        }
        .onChange(of: selectedTab) { newTab in
            if newTab == .settings {
                controller.loadConfig()
                syncDraftFromConfig()
            }
        }
        .onChange(of: controller.config) { _ in
            if selectedTab == .overview {
                syncDraftFromConfig()
            }
        }
    }

    // MARK: - Header

    private var headerView: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(headerDotColor)
                .frame(width: 9, height: 9)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("LLMPipe")
                        .font(.headline)
                    Text(":\(controller.activePort)")
                        .font(.system(.caption, design: .monospaced))
                        .foregroundColor(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.secondary.opacity(0.12))
                        .cornerRadius(4)
                }
                Text(headerStatusText)
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }

            Spacer()

            Button {
                controller.refreshNow()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12, weight: .medium))
            }
            .buttonStyle(.borderless)
            .help("Refresh Status")
            .disabled(controller.isBusy)
        }
    }

    private var headerDotColor: Color {
        switch controller.connectionState {
        case .running: return .green
        case .unauthorized: return .orange
        case .stopped: return .red
        case .notInstalled: return .gray
        }
    }

    private var headerStatusText: String {
        switch controller.connectionState {
        case .running: return "Gateway running"
        case .unauthorized: return "Auth token mismatch"
        case .stopped: return "Gateway stopped"
        case .notInstalled: return "Not installed"
        }
    }

    // MARK: - Banners

    @ViewBuilder
    private var statusBanners: some View {
        if controller.isBusy, let busy = controller.busyMessage {
            HStack(spacing: 6) {
                ProgressView()
                    .controlSize(.small)
                Text(busy)
                    .font(.caption)
                    .foregroundColor(.secondary)
                Spacer()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color.secondary.opacity(0.1))
            .cornerRadius(6)
        }

        if let error = controller.errorMessage {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundColor(.orange)
                    .font(.caption)
                Text(error)
                    .font(.caption)
                    .foregroundColor(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button {
                    controller.clearError()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                }
                .buttonStyle(.plain)
            }
            .padding(8)
            .background(Color.orange.opacity(0.14))
            .cornerRadius(6)
        }

        if let toast = controller.toastMessage {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundColor(.green)
                    .font(.caption)
                Text(toast)
                    .font(.caption)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color.green.opacity(0.14))
            .cornerRadius(6)
        }
    }

    // MARK: - Overview Tab

    private var overviewTab: some View {
        VStack(spacing: 10) {
            // Daemon controls
            if controller.connectionState == .notInstalled {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text("Data Dir")
                            .font(.caption)
                            .foregroundColor(.secondary)
                            .frame(width: 54, alignment: .leading)
                        TextField("~/.llmpipe", text: $controller.config.llmpipeHome)
                            .textFieldStyle(.roundedBorder)
                            .font(.caption)
                        Button("Choose…") {
                            controller.chooseDataDir()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }

                    Button {
                        controller.installInTerminal()
                    } label: {
                        Label("Install in Terminal", systemImage: "terminal")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                }
                .padding(8)
                .background(Color.primary.opacity(0.04))
                .cornerRadius(8)
            } else {
                HStack(spacing: 8) {
                    if controller.isRunning {
                        Button {
                            Task { await controller.stopGateway() }
                        } label: {
                            Label("Stop", systemImage: "stop.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .disabled(controller.isBusy)
                    } else {
                        Button {
                            Task { await controller.startGateway() }
                        } label: {
                            Label("Start", systemImage: "play.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(controller.isBusy)
                    }

                    Button {
                        Task { await controller.restartGateway() }
                    } label: {
                        Label("Restart", systemImage: "arrow.triangle.2.circlepath")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(controller.isBusy)
                }
            }

            // Providers & Quotas
            VStack(spacing: 8) {
                providerCard(
                    provider: .claude,
                    status: controller.currentStatus?.claude
                )
                providerCard(
                    provider: .codex,
                    status: controller.currentStatus?.codex
                )
                providerCard(
                    provider: .agy,
                    status: controller.currentStatus?.agy
                )
            }

            // Quick utilities
            HStack(spacing: 6) {
                Button {
                    controller.copyBaseURL()
                } label: {
                    Label("Copy URL", systemImage: "doc.on.doc")
                        .font(.caption)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help(controller.openAIBaseURL)

                Button {
                    controller.openLog()
                } label: {
                    Label("Open Log", systemImage: "doc.text")
                        .font(.caption)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button {
                    controller.refreshNow()
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                        .font(.caption)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(controller.isBusy)
            }
        }
    }

    private func providerCard(provider: BackendProvider, status: BackendStatus?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(providerDotColor(for: status))
                    .frame(width: 8, height: 8)

                Text(provider.displayName)
                    .font(.subheadline.weight(.medium))

                if let status {
                    Text("\(status.inUse)/\(status.maxConcurrent)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.secondary.opacity(0.12))
                        .cornerRadius(4)
                }

                Spacer()

                Button("Login") {
                    controller.loginProvider(provider)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }

            if let status {
                if !status.installed {
                    Text("Not installed")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                } else if !status.loggedIn {
                    Text("Not logged in")
                        .font(.caption2)
                        .foregroundColor(.orange)
                } else if let quota = status.quota, !quota.isEmpty {
                    VStack(spacing: 5) {
                        ForEach(quota.groups) { group in
                            let prefix = group.title.map { "\($0) · " } ?? ""
                            if let fiveHour = group.fiveHour {
                                quotaRow(label: "\(prefix)5h", window: fiveHour)
                            }
                            if let weekly = group.weekly {
                                quotaRow(label: "\(prefix)Weekly", window: weekly)
                            }
                        }
                    }
                } else {
                    Text("No quota data yet")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                }
            } else {
                Text(controller.isInstalled ? "Gateway offline" : "Install gateway to inspect")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }
        }
        .padding(8)
        .background(Color.primary.opacity(0.04))
        .cornerRadius(8)
    }

    private func providerDotColor(for status: BackendStatus?) -> Color {
        guard let status else { return .gray.opacity(0.6) }
        if !status.installed { return .gray }
        return status.loggedIn ? .green : .yellow
    }

    private func quotaRow(label: String, window: QuotaWindow) -> some View {
        let pct = window.clampedPercent
        return VStack(spacing: 2) {
            HStack {
                Text(label)
                    .font(.caption2)
                    .foregroundColor(.secondary)
                Spacer()
                if let resets = window.resetsAt {
                    Text("resets \(resets)")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                }
                Text("\(Int(pct.rounded()))%")
                    .font(.system(.caption2, design: .monospaced).weight(.semibold))
                    .foregroundColor(quotaColor(for: pct))
                    .frame(width: 34, alignment: .trailing)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2.5)
                        .fill(Color.secondary.opacity(0.18))
                    RoundedRectangle(cornerRadius: 2.5)
                        .fill(quotaColor(for: pct))
                        .frame(width: geo.size.width * CGFloat(pct / 100.0))
                }
            }
            .frame(height: 5)
        }
    }

    private func quotaColor(for percent: Double) -> Color {
        if percent <= 15 { return .red }
        if percent <= 40 { return .orange }
        return .green
    }

    // MARK: - Settings Tab

    private var settingsTab: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                VStack(spacing: 6) {
                    settingField(label: "Port", text: $portText, placeholder: "42069")
                    settingField(label: "Max Concurrent", text: $maxConcurrentText, placeholder: "4 (1–64)")
                    settingField(label: "Default Model", text: $modelText, placeholder: "sonnet")
                    settingField(label: "Timeout (s)", text: $timeoutText, placeholder: "600")

                    HStack(spacing: 6) {
                        Text("Data Root")
                            .font(.caption)
                            .foregroundColor(.secondary)
                            .frame(width: 96, alignment: .leading)
                        TextField("~/.llmpipe", text: $llmpipeHomeText)
                            .textFieldStyle(.roundedBorder)
                            .font(.caption)
                        Button("Choose…") {
                            controller.chooseDataDir(initialPath: llmpipeHomeText) { chosen in
                                llmpipeHomeText = chosen
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    .help("LLMPIPE_HOME root directory (default ~/.llmpipe)")

                    settingField(label: "Codex Home", text: $codexHomeText, placeholder: "~/.llmpipe/codex")
                    settingField(label: "Agy Project", text: $agyProjectText, placeholder: "llmpipe")

                    HStack(spacing: 8) {
                        Text("Bearer Token")
                            .font(.caption)
                            .foregroundColor(.secondary)
                            .frame(width: 96, alignment: .leading)

                        Group {
                            if showToken {
                                TextField("Optional", text: $tokenText)
                            } else {
                                SecureField("Optional", text: $tokenText)
                            }
                        }
                        .textFieldStyle(.roundedBorder)
                        .font(.caption)

                        Button {
                            showToken.toggle()
                        } label: {
                            Image(systemName: showToken ? "eye.slash" : "eye")
                                .font(.caption)
                        }
                        .buttonStyle(.borderless)
                        .help(showToken ? "Hide token" : "Show token")
                    }
                }

                Button {
                    saveSettings()
                } label: {
                    Text("Save & Restart")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)
                .disabled(!controller.isInstalled || controller.isBusy)

                Divider()

                // Launch at Login
                VStack(alignment: .leading, spacing: 6) {
                    Text("Launch at Login")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(.secondary)

                    Toggle("Gateway daemon (RunAtLoad)", isOn: Binding(
                        get: { controller.config.runAtLoad },
                        set: { controller.setRunAtLoad($0) }
                    ))
                    .font(.caption)
                    .disabled(!controller.isInstalled || controller.isBusy)

                    Toggle("Menu bar app (LLMPipeBar)", isOn: Binding(
                        get: { controller.launchBarAtLogin },
                        set: { controller.setLaunchBarAtLogin($0) }
                    ))
                    .font(.caption)
                    .disabled(!controller.canManageLoginItem)

                    if !controller.canManageLoginItem {
                        Text("Run from LLMPipeBar.app bundle to manage login item.")
                            .font(.caption2)
                            .foregroundColor(.secondary)
                    }
                }

                Divider()

                // Maintenance
                VStack(alignment: .leading, spacing: 6) {
                    Text("Maintenance")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(.secondary)

                    HStack(spacing: 8) {
                        Button("Reset Caches...") {
                            pendingAction = .reset
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .frame(maxWidth: .infinity)
                        .disabled(!controller.isInstalled || controller.isBusy)

                        Button("Uninstall...") {
                            pendingAction = .uninstall
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .controlSize(.small)
                        .frame(maxWidth: .infinity)
                        .disabled(controller.isBusy)
                    }
                }
            }
            .padding(.trailing, 2)
        }
        .frame(maxHeight: 370)
    }

    private func settingField(label: String, text: Binding<String>, placeholder: String) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .font(.caption)
                .foregroundColor(.secondary)
                .frame(width: 96, alignment: .leading)
            TextField(placeholder, text: text)
                .textFieldStyle(.roundedBorder)
                .font(.caption)
        }
    }

    private func syncDraftFromConfig() {
        let cfg = controller.config
        portText = String(cfg.port)
        maxConcurrentText = String(cfg.maxConcurrent)
        modelText = cfg.model
        timeoutText = String(cfg.timeoutSecs)
        llmpipeHomeText = cfg.llmpipeHome
        codexHomeText = cfg.codexHome
        agyProjectText = cfg.agyProject
        tokenText = cfg.token
    }

    private func saveSettings() {
        guard let port = Int(portText.trimmingCharacters(in: .whitespaces)), (1...65535).contains(port) else {
            controller.setCommandError("Port must be an integer between 1 and 65535.")
            return
        }
        guard let maxConc = Int(maxConcurrentText.trimmingCharacters(in: .whitespaces)),
              GatewayConfig.maxConcurrentRange.contains(maxConc) else {
            controller.setCommandError("Max Concurrent must be between \(GatewayConfig.maxConcurrentRange.lowerBound) and \(GatewayConfig.maxConcurrentRange.upperBound).")
            return
        }
        guard let timeout = Int(timeoutText.trimmingCharacters(in: .whitespaces)), timeout >= 1 else {
            controller.setCommandError("Timeout must be at least 1 second.")
            return
        }

        var updated = controller.config
        updated.port = port
        updated.maxConcurrent = maxConc
        updated.model = modelText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.timeoutSecs = timeout
        updated.llmpipeHome = llmpipeHomeText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.codexHome = codexHomeText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.agyProject = agyProjectText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.token = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)

        Task {
            await controller.saveConfigAndRestart(updated)
        }
    }

    // MARK: - Footer

    private var footerView: some View {
        HStack {
            if let last = controller.lastUpdated {
                Text("Updated \(Self.timeFormatter.string(from: last))")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            } else {
                Text("LLMPipeBar")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }
            Spacer()
            Button("Quit") {
                NSApplication.shared.terminate(nil)
            }
            .buttonStyle(.borderless)
            .font(.caption)
            .foregroundColor(.secondary)
        }
    }

    // MARK: - Confirmation Overlay

    private func confirmationOverlay(for action: PendingDestructiveAction) -> some View {
        ZStack {
            Color.black.opacity(0.35)
                .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 10) {
                Text(action.title)
                    .font(.headline)
                Text(action.message)
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    Spacer()
                    Button("Cancel") {
                        pendingAction = nil
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button(action.confirmLabel) {
                        let chosen = action
                        pendingAction = nil
                        Task {
                            switch chosen {
                            case .reset:
                                await controller.resetGateway()
                            case .uninstall:
                                await controller.uninstallGateway()
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(action == .uninstall ? .red : .accentColor)
                    .controlSize(.small)
                }
            }
            .padding(14)
            .background(.regularMaterial)
            .cornerRadius(10)
            .shadow(radius: 10)
            .padding(16)
        }
    }

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f
    }()
}
