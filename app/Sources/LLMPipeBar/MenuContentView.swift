import AppKit
import SwiftUI

struct MenuContentView: View {
    @ObservedObject var controller: GatewayController
    @Environment(\.openWindow) private var openWindow

    @State private var showingSettings: Bool = false
    @State private var pendingAction: PendingDestructiveAction?
    @State private var copiedPort: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?

    // Settings draft state (5 fields)
    @State private var portText: String = ""
    @State private var maxConcurrentText: String = ""
    @State private var timeoutText: String = ""
    @State private var llmpipeHomeText: String = ""
    @State private var tokenText: String = ""
    @State private var showToken: Bool = false

    private enum PendingDestructiveAction {
        case reset
        case uninstall

        var summary: String {
            switch self {
            case .reset:
                return "Clears transcripts, caches, and logs. Logins stay intact."
            case .uninstall:
                return "Removes the service, state, and binary, then quits."
            }
        }

        var confirmLabel: String {
            switch self {
            case .reset: return "Reset Cache"
            case .uninstall: return "Uninstall"
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            headerView
            statusBanners

            if showingSettings {
                settingsView
            } else {
                overviewView
            }

            Divider()
            footerView
        }
        .padding(14)
        .frame(width: 320)
        .fixedSize(horizontal: false, vertical: true)
        .onAppear {
            syncDraftFromConfig()
            controller.refreshNow()
        }
        .onChange(of: showingSettings) { isSettings in
            pendingAction = nil
            if isSettings {
                controller.loadConfig()
                syncDraftFromConfig()
            }
        }
        .onChange(of: controller.config) { _ in
            if !showingSettings {
                syncDraftFromConfig()
            }
        }
    }

    // MARK: - Header

    private var headerView: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(headerDotColor)
                .frame(width: 8, height: 8)

            Text("LLMPipe")
                .font(.headline)

            Button {
                copyEndpoint()
            } label: {
                HStack(spacing: 4) {
                    if copiedPort {
                        Image(systemName: "checkmark")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundColor(.green)
                        Text("Copied")
                            .font(.system(.caption, design: .monospaced))
                            .foregroundColor(.green)
                    } else {
                        Text(verbatim: ":\(controller.activePort)")
                            .font(.system(.caption, design: .monospaced))
                            .foregroundColor(.secondary)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    (copiedPort ? Color.green : Color.secondary).opacity(0.12)
                )
                .cornerRadius(4)
            }
            .buttonStyle(.plain)
            .help("Copy \(controller.openAIBaseURL)")

            Spacer()

            if showingSettings {
                Button {
                    showingSettings = false
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 11, weight: .semibold))
                        Text("Done")
                            .font(.callout.weight(.medium))
                    }
                }
                .buttonStyle(.borderless)
            } else {
                Button {
                    controller.refreshNow()
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(.secondary)
                        .opacity(controller.isBusy ? 0.4 : 1.0)
                }
                .buttonStyle(.borderless)
                .help("Refresh Status")
                .disabled(controller.isBusy)

                Button {
                    showingSettings = true
                } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(.secondary)
                }
                .buttonStyle(.borderless)
                .help("Settings")
            }
        }
    }

    private var headerDotColor: Color {
        switch controller.connectionState {
        case .running(let status):
            switch status.worstQuotaSeverity {
            case .critical: return .red
            case .low: return .orange
            case .normal:
                let installed = [status.claude, status.codex, status.agy].filter(\.installed)
                let needsLogin = !installed.isEmpty && installed.contains { !$0.loggedIn }
                return needsLogin ? .orange : .green
            }
        case .unauthorized:
            return .orange
        case .stopped, .notInstalled:
            return .gray
        }
    }

    private func copyEndpoint() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(controller.openAIBaseURL, forType: .string)
        copiedResetTask?.cancel()
        copiedPort = true
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.6))
            if !Task.isCancelled {
                copiedPort = false
            }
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
                    .padding(.top, 1)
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
                        .foregroundColor(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(8)
            .background(Color.orange.opacity(0.12))
            .cornerRadius(6)
        }
    }

    // MARK: - Overview

    @ViewBuilder
    private var overviewView: some View {
        if controller.connectionState == .notInstalled {
            notInstalledView
        } else {
            installedOverviewView
        }
    }

    private var notInstalledView: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Not set up")
                .font(.caption)
                .foregroundColor(.secondary)

            Button {
                openWindow(id: "setup-wizard")
                NSApp.activate(ignoringOtherApps: true)
            } label: {
                Text("Start Setup…")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.regular)
            .disabled(controller.isBusy)
        }
    }

    private var installedOverviewView: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Compact control row
            HStack(spacing: 6) {
                if controller.isRunning {
                    Button {
                        Task { await controller.stopGateway() }
                    } label: {
                        Text("Stop")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.isBusy)
                } else {
                    Button {
                        Task { await controller.startGateway() }
                    } label: {
                        Text("Start")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(controller.isBusy)
                }

                Button {
                    Task { await controller.restartGateway() }
                } label: {
                    Text("Restart")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(controller.isBusy)

                Button {
                    controller.openLog()
                } label: {
                    Text("Logs")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }

            if let entries = controller.currentStatus?.lowQuotaEntries(threshold: 10), !entries.isEmpty {
                lowQuotaBanner(entries: entries)
            }

            Divider()

            // Providers list (flat rows separated by dividers)
            VStack(spacing: 0) {
                providerRow(provider: .claude, status: controller.currentStatus?.claude)
                Divider().padding(.vertical, 7)
                providerRow(provider: .codex, status: controller.currentStatus?.codex)
                Divider().padding(.vertical, 7)
                providerRow(provider: .agy, status: controller.currentStatus?.agy)
            }
        }
    }

    private func lowQuotaBanner(entries: [LowQuotaEntry]) -> some View {
        let isCritical = entries.contains { $0.severity == .critical }
        let tint: Color = isCritical ? .red : .orange
        let summary = entries
            .map { "\($0.provider.displayName) \(Int(floor($0.remainingPercent)))%" }
            .joined(separator: ", ")
        return HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption2)
                .foregroundColor(tint)
            Text(verbatim: "Low quota: \(summary)")
                .font(.caption)
                .foregroundColor(.primary)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(tint.opacity(0.12))
        .cornerRadius(6)
    }

    private func providerRow(provider: BackendProvider, status: BackendStatus?) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Circle()
                    .fill(providerDotColor(for: status))
                    .frame(width: 7, height: 7)

                Text(provider.displayName)
                    .font(.subheadline.weight(.medium))

                if let status, status.inUse > 0 {
                    Text(verbatim: "\(status.inUse)/\(status.maxConcurrent)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.secondary.opacity(0.12))
                        .cornerRadius(4)
                }

                Spacer(minLength: 6)

                providerTrailingView(provider: provider, status: status)
            }

            if let status, status.installed, status.loggedIn, let quota = status.quota, !quota.isEmpty {
                if quota.groups.count == 1, let group = quota.groups.first {
                    quotaBarView(for: group)
                } else {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(quota.groups) { group in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(group.title ?? "")
                                        .font(.caption2)
                                        .foregroundColor(.secondary)
                                    Spacer()
                                    Text(verbatim: quotaSummaryText(for: group))
                                        .font(.system(.caption2, design: .monospaced))
                                        .foregroundColor(quotaTextColor(for: group.severity))
                                }
                                quotaBarView(for: group)
                            }
                        }
                    }
                    .padding(.leading, 14)
                }
            }
        }
    }

    @ViewBuilder
    private func providerTrailingView(provider: BackendProvider, status: BackendStatus?) -> some View {
        if let status {
            if !status.installed {
                Text("Not set up")
                    .font(.caption)
                    .foregroundColor(.secondary)
            } else if !status.loggedIn {
                Button("Sign in") {
                    controller.loginProvider(provider)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            } else if let quota = status.quota, !quota.isEmpty {
                if quota.groups.count == 1, let group = quota.groups.first {
                    Text(verbatim: quotaSummaryText(for: group))
                        .font(.system(.caption, design: .monospaced))
                        .foregroundColor(quotaTextColor(for: group.severity))
                }
            } else {
                Text("Ready")
                    .font(.caption)
                    .foregroundColor(.secondary)
            }
        } else {
            Text("Offline")
                .font(.caption)
                .foregroundColor(.secondary)
        }
    }

    private func quotaSummaryText(for group: QuotaGroup) -> String {
        var parts: [String] = []
        if let fiveHour = group.fiveHour {
            parts.append("5h \(Int(floor(fiveHour.clampedPercent)))%")
        }
        if let weekly = group.weekly {
            parts.append("7d \(Int(floor(weekly.clampedPercent)))%")
        }
        return parts.joined(separator: " · ")
    }

    private func quotaBarView(for group: QuotaGroup) -> some View {
        let pct = min(
            group.fiveHour?.clampedPercent ?? 100,
            group.weekly?.clampedPercent ?? 100
        )
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.secondary.opacity(0.16))
                Capsule()
                    .fill(quotaColor(for: pct))
                    .frame(width: max(0, geo.size.width * CGFloat(pct / 100.0)))
            }
        }
        .frame(height: 3)
    }

    private func providerDotColor(for status: BackendStatus?) -> Color {
        guard let status else { return .gray.opacity(0.6) }
        if !status.installed { return .gray.opacity(0.6) }
        guard status.loggedIn else { return .orange }
        switch status.quotaSeverity {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .green
        }
    }

    private func quotaColor(for percent: Double) -> Color {
        switch QuotaSeverity.from(remainingPercent: percent) {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .green
        }
    }

    private func quotaTextColor(for severity: QuotaSeverity) -> Color {
        switch severity {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .secondary
        }
    }

    // MARK: - Settings

    private static let labelWidth: CGFloat = 92

    private var settingsView: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(spacing: 7) {
                settingField(label: "Port", text: $portText, placeholder: "42069")
                settingField(label: "Concurrency", text: $maxConcurrentText, placeholder: "4")
                settingField(label: "Timeout (s)", text: $timeoutText, placeholder: "600")

                HStack(spacing: 8) {
                    Text("Data Dir")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .frame(width: Self.labelWidth, alignment: .leading)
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

                HStack(spacing: 8) {
                    Text("Token")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .frame(width: Self.labelWidth, alignment: .leading)

                    Group {
                        if showToken {
                            TextField("Optional Bearer token", text: $tokenText)
                        } else {
                            SecureField("Optional Bearer token", text: $tokenText)
                        }
                    }
                    .textFieldStyle(.roundedBorder)
                    .font(.caption)

                    Button {
                        showToken.toggle()
                    } label: {
                        Image(systemName: showToken ? "eye.slash" : "eye")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .help(showToken ? "Hide token" : "Show token")
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                Toggle("Start Gateway at Login", isOn: Binding(
                    get: { controller.config.runAtLoad },
                    set: { controller.setRunAtLoad($0) }
                ))
                .font(.caption)
                .disabled(!controller.isInstalled || controller.isBusy)

                Toggle("Launch Menu Bar at Login", isOn: Binding(
                    get: { controller.launchBarAtLogin },
                    set: { controller.setLaunchBarAtLogin($0) }
                ))
                .font(.caption)
                .disabled(!controller.canManageLoginItem)

                Toggle("Low Quota Alerts", isOn: Binding(
                    get: { controller.lowQuotaAlertsEnabled },
                    set: { controller.setLowQuotaAlertsEnabled($0) }
                ))
                .font(.caption)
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

            if let action = pendingAction {
                VStack(alignment: .leading, spacing: 6) {
                    Text(action.summary)
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        Button("Cancel") {
                            pendingAction = nil
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .frame(maxWidth: .infinity)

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
                        .frame(maxWidth: .infinity)
                    }
                }
            } else {
                HStack(spacing: 8) {
                    Button("Reset Cache") {
                        pendingAction = .reset
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .frame(maxWidth: .infinity)
                    .disabled(!controller.isInstalled || controller.isBusy)

                    Button("Uninstall") {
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
    }

    private func settingField(label: String, text: Binding<String>, placeholder: String) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .font(.caption)
                .foregroundColor(.secondary)
                .frame(width: Self.labelWidth, alignment: .leading)
            TextField(placeholder, text: text)
                .textFieldStyle(.roundedBorder)
                .font(.caption)
        }
    }

    private func syncDraftFromConfig() {
        let cfg = controller.config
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

        var updated = controller.config
        updated.port = port
        updated.maxConcurrent = maxConc
        updated.timeoutSecs = timeout
        updated.llmpipeHome = llmpipeHomeText.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.token = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)

        Task {
            await controller.saveConfigAndRestart(updated)
        }
    }

    // MARK: - Footer

    private var footerView: some View {
        HStack {
            if let toast = controller.toastMessage {
                Text(toast)
                    .font(.caption2)
                    .foregroundColor(.green)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } else if let last = controller.lastUpdated {
                Text("Updated \(Self.timeFormatter.string(from: last))")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            } else {
                Text("LLMPipe")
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

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()
}
