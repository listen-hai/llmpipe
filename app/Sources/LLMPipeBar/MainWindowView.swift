import AppKit
import SwiftUI

struct MainWindowView: View {
    @ObservedObject var controller: GatewayController

    private enum SidebarTab: String, CaseIterable, Identifiable {
        case overview
        case providers
        case settings

        var id: String { rawValue }

        var title: String {
            switch self {
            case .overview: return "Overview"
            case .providers: return "Providers"
            case .settings: return "Settings"
            }
        }

        var symbolName: String {
            switch self {
            case .overview: return "gauge.medium"
            case .providers: return "cpu"
            case .settings: return "gearshape"
            }
        }
    }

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

    @State private var selectedTab: SidebarTab = .overview
    @State private var showingSetupWizard: Bool = false

    // Overview state
    @State private var copiedEndpoint: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?

    // Providers state
    @State private var claudeTokenDraft: String = ""

    // Settings draft state
    @State private var portText: String = ""
    @State private var maxConcurrentText: String = ""
    @State private var timeoutText: String = ""
    @State private var llmpipeHomeText: String = ""
    @State private var tokenText: String = ""
    @State private var showToken: Bool = false
    @State private var activeAlert: DestructiveAlert?

    private static let settingsLabelWidth: CGFloat = 128

    var body: some View {
        Group {
            if !controller.isInstalled || showingSetupWizard {
                SetupWizardView(controller: controller) {
                    showingSetupWizard = false
                    selectedTab = .overview
                    controller.refreshNow()
                    Task { await controller.refreshProviderAuthStatus() }
                }
            } else {
                dashboardView
            }
        }
        .frame(width: 640, height: 460)
        .onAppear {
            if !controller.isInstalled {
                showingSetupWizard = true
            }
            syncDraftFromConfig()
            controller.refreshNow()
            Task { await controller.refreshProviderAuthStatus() }
        }
        .onChange(of: controller.isInstalled) { installed in
            if !installed {
                showingSetupWizard = true
            }
        }
        .onChange(of: selectedTab) { tab in
            if tab == .settings {
                controller.loadConfig()
                syncDraftFromConfig()
            } else if tab == .providers {
                controller.loadConfig()
                Task { await controller.refreshProviderAuthStatus() }
            }
        }
        .onChange(of: controller.config) { _ in
            if selectedTab != .settings {
                syncDraftFromConfig()
            }
        }
        .onDisappear {
            copiedResetTask?.cancel()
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

    // MARK: - Dashboard Shell

    private var dashboardView: some View {
        HStack(spacing: 0) {
            sidebarView
                .frame(width: 160)
                .frame(maxHeight: .infinity)
                .background(Color(nsColor: .controlBackgroundColor).opacity(0.65))

            Divider()

            VStack(spacing: 0) {
                bannersView
                contentPane
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    // MARK: - Sidebar

    private var sidebarView: some View {
        VStack(alignment: .leading, spacing: 0) {
            // App identity & status badge
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(nsImage: NSApp.applicationIconImage)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: 28, height: 28)

                    Text("LLMPipe")
                        .font(.headline)
                        .lineLimit(1)
                }

                statusBadgePill
            }
            .padding(.horizontal, 14)
            .padding(.top, 16)
            .padding(.bottom, 16)

            // Navigation items
            VStack(spacing: 3) {
                ForEach(SidebarTab.allCases) { tab in
                    sidebarItem(tab)
                }
            }
            .padding(.horizontal, 10)

            Spacer()

            Divider()
                .padding(.horizontal, 12)
                .padding(.bottom, 12)

            // Bottom quick action
            VStack(alignment: .leading, spacing: 8) {
                if controller.isRunning {
                    Button {
                        Task { await controller.stopGateway() }
                    } label: {
                        Label("Stop Gateway", systemImage: "stop.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.regular)
                    .disabled(controller.isBusy)
                } else {
                    Button {
                        Task { await controller.startGateway() }
                    } label: {
                        Label("Start Gateway", systemImage: "play.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                    .disabled(controller.isBusy)
                }

                if let last = controller.lastUpdated {
                    Text("Updated \(Self.timeFormatter.string(from: last))")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 14)
        }
    }

    private func sidebarItem(_ tab: SidebarTab) -> some View {
        let isSelected = (selectedTab == tab)
        return Button {
            selectedTab = tab
        } label: {
            HStack(spacing: 8) {
                Image(systemName: tab.symbolName)
                    .font(.system(size: 13, weight: .medium))
                    .frame(width: 18, alignment: .center)
                Text(tab.title)
                    .font(.callout.weight(isSelected ? .semibold : .regular))
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .foregroundColor(isSelected ? .accentColor : .primary)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? Color.accentColor.opacity(0.14) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var statusBadgePill: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(statusDotColor)
                .frame(width: 7, height: 7)
            Text(verbatim: statusBadgeText)
                .font(.caption.weight(.medium))
                .foregroundColor(statusDotColor == .gray ? .secondary : .primary)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(statusDotColor.opacity(0.14))
        .clipShape(Capsule())
    }

    private var statusBadgeText: String {
        switch controller.connectionState {
        case .running(let status):
            return "Running :\(status.port)"
        case .stopped:
            return "Stopped"
        case .unauthorized:
            return "Auth Error"
        case .notInstalled:
            return "Not Set Up"
        }
    }

    private var statusDotColor: Color {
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

    // MARK: - Top Banners

    @ViewBuilder
    private var bannersView: some View {
        VStack(spacing: 6) {
            if controller.isBusy, let busy = controller.busyMessage {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(busy)
                        .font(.caption)
                        .foregroundColor(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.secondary.opacity(0.1))
                .cornerRadius(8)
            }

            if let toast = controller.toastMessage {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundColor(.green)
                        .font(.callout)
                    Text(toast)
                        .font(.callout.weight(.medium))
                        .foregroundColor(.primary)
                        .lineLimit(2)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.green.opacity(0.14))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .stroke(Color.green.opacity(0.3), lineWidth: 1)
                )
                .cornerRadius(8)
            }

            if let error = controller.errorMessage {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundColor(.orange)
                        .font(.callout)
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
                            .font(.caption2.weight(.semibold))
                            .foregroundColor(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.14))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .stroke(Color.orange.opacity(0.3), lineWidth: 1)
                )
                .cornerRadius(8)
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, (controller.isBusy || controller.toastMessage != nil || controller.errorMessage != nil) ? 14 : 0)
    }

    // MARK: - Content Router

    @ViewBuilder
    private var contentPane: some View {
        switch selectedTab {
        case .overview:
            overviewPane
        case .providers:
            providersPane
        case .settings:
            settingsPane
        }
    }

    // MARK: - Overview Pane

    private var overviewPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("Overview")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    Button {
                        controller.refreshNow()
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.isBusy)
                }

                // Gateway Hero Card
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        Circle()
                            .fill(statusDotColor)
                            .frame(width: 10, height: 10)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(controller.isRunning ? "Gateway Running" : "Gateway Stopped")
                                .font(.headline)
                            Text("Local OpenAI-compatible endpoint")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }

                        Spacer()

                        Button("Restart") {
                            Task { await controller.restartGateway() }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(controller.isBusy)

                        Button("Open Logs") {
                            controller.openLog()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }

                    HStack(spacing: 8) {
                        Text(verbatim: controller.openAIBaseURL)
                            .font(.system(.callout, design: .monospaced))
                            .textSelection(.enabled)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        Spacer()

                        Button {
                            copyEndpoint()
                        } label: {
                            if copiedEndpoint {
                                Label("Copied ✓", systemImage: "checkmark")
                                    .foregroundColor(.green)
                            } else {
                                Label("Copy", systemImage: "doc.on.doc")
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(Color.secondary.opacity(0.08))
                    .cornerRadius(7)
                }
                .padding(14)
                .background(Color(nsColor: .controlBackgroundColor))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
                )
                .cornerRadius(10)

                // Low-quota banner (<= 20%)
                if let entries = controller.currentStatus?.lowQuotaEntries(threshold: 20), !entries.isEmpty {
                    lowQuotaBanner(entries: entries)
                }

                // Quotas Table Card
                VStack(alignment: .leading, spacing: 10) {
                    Text("Quotas")
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(.secondary)

                    VStack(spacing: 0) {
                        quotaRow(provider: .claude, status: controller.currentStatus?.claude)
                        Divider().padding(.vertical, 10)
                        quotaRow(provider: .codex, status: controller.currentStatus?.codex)
                        Divider().padding(.vertical, 10)
                        quotaRow(provider: .agy, status: controller.currentStatus?.agy)
                    }
                    .padding(14)
                    .background(Color(nsColor: .controlBackgroundColor))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10)
                            .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
                    )
                    .cornerRadius(10)
                }
            }
            .padding(20)
        }
    }

    private func lowQuotaBanner(entries: [LowQuotaEntry]) -> some View {
        let isCritical = entries.contains { $0.severity == .critical }
        let tint: Color = isCritical ? .red : .orange
        let summary = entries
            .map { "\($0.provider.displayName) \(Int(floor($0.remainingPercent)))%" }
            .joined(separator: ", ")
        return HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.callout)
                .foregroundColor(tint)
            Text(verbatim: "Low quota: \(summary)")
                .font(.callout.weight(.medium))
                .foregroundColor(.primary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(tint.opacity(0.14))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(tint.opacity(0.3), lineWidth: 1)
        )
        .cornerRadius(8)
    }

    private func quotaRow(provider: BackendProvider, status: BackendStatus?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(providerDotColor(for: status))
                    .frame(width: 8, height: 8)

                Text(provider.displayName)
                    .font(.callout.weight(.semibold))

                if let status, status.inUse > 0 {
                    Text(verbatim: "\(status.inUse)/\(status.maxConcurrent) active")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(.accentColor)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.12))
                        .clipShape(Capsule())
                }

                Spacer()

                quotaRowTrailing(provider: provider, status: status)
            }

            if let status, status.installed, status.loggedIn, let quota = status.quota, !quota.isEmpty {
                if quota.groups.count == 1, let group = quota.groups.first {
                    quotaBarView(for: group)
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(quota.groups) { group in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(group.title ?? "")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                    Spacer()
                                    Text(verbatim: quotaSummaryText(for: group))
                                        .font(.system(.caption, design: .monospaced))
                                        .foregroundColor(quotaTextColor(for: group.severity))
                                }
                                quotaBarView(for: group)
                            }
                        }
                    }
                    .padding(.leading, 16)
                }
            }
        }
    }

    @ViewBuilder
    private func quotaRowTrailing(provider: BackendProvider, status: BackendStatus?) -> some View {
        if let status {
            if !status.installed {
                Text("CLI not installed")
                    .font(.caption)
                    .foregroundColor(.secondary)
            } else if !status.loggedIn {
                Button("Connect") {
                    selectedTab = .providers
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
                    .foregroundColor(.green)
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
        .frame(height: 5)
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

    private func copyEndpoint() {
        controller.copyBaseURL()
        copiedResetTask?.cancel()
        copiedEndpoint = true
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.8))
            if !Task.isCancelled {
                copiedEndpoint = false
            }
        }
    }

    // MARK: - Providers Pane

    private var providersPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("Providers")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    Button {
                        controller.refreshNow()
                        Task { await controller.refreshProviderAuthStatus() }
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.isBusy)
                }

                claudeProviderCard
                codexProviderCard
                agyProviderCard
            }
            .padding(20)
        }
    }

    private var claudeProviderCard: some View {
        let configured = controller.hasClaudeToken || (controller.currentStatus?.claude.loggedIn == true)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Claude")
                    .font(.headline)

                Text("claude CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                statusCapsule(
                    text: configured ? "Token saved ✓" : "Not configured",
                    isConnected: configured
                )
            }

            HStack(spacing: 8) {
                SecureField("Paste CLAUDE_CODE_OAUTH_TOKEN", text: $claudeTokenDraft)
                    .textFieldStyle(.roundedBorder)

                Button("Save Token") {
                    let token = claudeTokenDraft
                    Task {
                        let ok = await controller.saveClaudeToken(token)
                        if ok {
                            claudeTokenDraft = ""
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    claudeTokenDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || controller.isBusy
                )
            }

            HStack(spacing: 8) {
                Button("Get Token") {
                    controller.openClaudeSetupInTerminal()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button("Copy Command") {
                    controller.copyClaudeSetupCommand()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()
            }
        }
        .padding(14)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
        )
        .cornerRadius(10)
    }

    private var codexProviderCard: some View {
        let connected = controller.codexSignedIn || (controller.currentStatus?.codex.loggedIn == true)
        let isSigningIn = controller.signingInProvider == .codex
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Codex")
                    .font(.headline)

                Text("codex CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                statusCapsule(
                    text: connected ? "Connected ✓" : "Not connected",
                    isConnected: connected
                )
            }

            HStack(spacing: 10) {
                if isSigningIn {
                    ProgressView()
                        .controlSize(.small)
                    Text("Waiting for browser sign-in…")
                        .font(.callout)
                        .foregroundColor(.secondary)
                    Spacer()
                    Button("Cancel") {
                        controller.cancelSignIn()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else {
                    Text("Isolated auth in \(controller.config.effectiveDataDir)/codex")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()
                    if connected {
                        Button("Sign in in Browser") {
                            Task { await controller.signInCodex() }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil)
                    } else {
                        Button("Sign in in Browser") {
                            Task { await controller.signInCodex() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil)
                    }
                }
            }
        }
        .padding(14)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
        )
        .cornerRadius(10)
    }

    private var agyProviderCard: some View {
        let connected = controller.agySignedIn || (controller.currentStatus?.agy.loggedIn == true)
        let isSigningIn = controller.signingInProvider == .agy
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Agy")
                    .font(.headline)

                Text("agy CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                statusCapsule(
                    text: connected ? "Connected ✓" : "Not connected",
                    isConnected: connected
                )
            }

            HStack(spacing: 10) {
                if isSigningIn {
                    ProgressView()
                        .controlSize(.small)
                    Text("Waiting for browser sign-in…")
                        .font(.callout)
                        .foregroundColor(.secondary)
                    Spacer()
                    Button("Cancel") {
                        controller.cancelSignIn()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else {
                    Text("Uses `agy login` browser OAuth flow")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    Spacer()
                    if connected {
                        Button("Sign in in Browser") {
                            Task { await controller.signInAgy() }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil)
                    } else {
                        Button("Sign in in Browser") {
                            Task { await controller.signInAgy() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil)
                    }
                }
            }
        }
        .padding(14)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
        )
        .cornerRadius(10)
    }

    private func statusCapsule(text: String, isConnected: Bool) -> some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundColor(isConnected ? .green : .secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background((isConnected ? Color.green : Color.secondary).opacity(0.14))
            .clipShape(Capsule())
    }

    // MARK: - Settings Pane

    private var settingsPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Settings")
                    .font(.title3.weight(.semibold))

                // Form card
                VStack(alignment: .leading, spacing: 11) {
                    settingsFieldRow(label: "Port", text: $portText, placeholder: "42069")
                    settingsFieldRow(label: "Concurrency (1–64)", text: $maxConcurrentText, placeholder: "4")
                    settingsFieldRow(label: "Timeout (s)", text: $timeoutText, placeholder: "600")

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

                    Divider()
                        .padding(.vertical, 2)

                    VStack(alignment: .leading, spacing: 8) {
                        Toggle("Start Gateway at Login", isOn: Binding(
                            get: { controller.config.runAtLoad },
                            set: { controller.setRunAtLoad($0) }
                        ))
                        .disabled(!controller.isInstalled || controller.isBusy)

                        Toggle("Launch App at Login", isOn: Binding(
                            get: { controller.launchBarAtLogin },
                            set: { controller.setLaunchBarAtLogin($0) }
                        ))
                        .disabled(!controller.canManageLoginItem)

                        Toggle("Low Quota Alerts", isOn: Binding(
                            get: { controller.lowQuotaAlertsEnabled },
                            set: { controller.setLowQuotaAlertsEnabled($0) }
                        ))
                    }

                    HStack {
                        Spacer()
                        Button("Save & Restart") {
                            saveSettings()
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(!controller.isInstalled || controller.isBusy)
                    }
                    .padding(.top, 4)
                }
                .padding(14)
                .background(Color(nsColor: .controlBackgroundColor))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
                )
                .cornerRadius(10)

                // Danger zone
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Maintenance")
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
                .padding(14)
                .background(Color(nsColor: .controlBackgroundColor))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(Color.secondary.opacity(0.16), lineWidth: 1)
                )
                .cornerRadius(10)
            }
            .padding(20)
        }
    }

    private func settingsFieldRow(label: String, text: Binding<String>, placeholder: String) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.callout)
                .foregroundColor(.secondary)
                .frame(width: Self.settingsLabelWidth, alignment: .leading)
            TextField(placeholder, text: text)
                .textFieldStyle(.roundedBorder)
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

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()
}
