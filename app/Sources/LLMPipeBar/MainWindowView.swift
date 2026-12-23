import AppKit
import SwiftUI

struct MainWindowView: View {
    @ObservedObject var controller: GatewayController

    private enum SidebarTab: String, CaseIterable, Identifiable {
        case overview
        case providers
        case logs
        case settings

        var id: String { rawValue }

        var title: String {
            switch self {
            case .overview: return "Overview"
            case .providers: return "Providers"
            case .logs: return "Logs"
            case .settings: return "Settings"
            }
        }

        var symbolName: String {
            switch self {
            case .overview: return "gauge.medium"
            case .providers: return "cpu"
            case .logs: return "doc.text"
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

    private enum ProviderPillState {
        case connected(String)
        case notConnected
        case notInstalled
    }

    @State private var selectedTab: SidebarTab = .overview
    @State private var showingSetupWizard: Bool = false

    // Overview state
    @State private var copiedEndpoint: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?
    @State private var pulseActive: Bool = false

    // Providers state
    @State private var claudeTokenDraft: String = ""

    // Logs state
    @State private var logText: String = ""
    @State private var logSizeBytes: UInt64 = 0

    // Settings draft state
    @State private var portText: String = ""
    @State private var maxConcurrentText: String = ""
    @State private var timeoutText: String = ""
    @State private var llmpipeHomeText: String = ""
    @State private var tokenText: String = ""
    @State private var showToken: Bool = false
    @State private var activeAlert: DestructiveAlert?

    private static let settingsLabelWidth: CGFloat = 128

    private var hasUnsavedChanges: Bool {
        let saved = controller.savedConfig
        if portText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.port) { return true }
        if maxConcurrentText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.maxConcurrent) { return true }
        if timeoutText.trimmingCharacters(in: .whitespacesAndNewlines) != String(saved.timeoutSecs) { return true }
        if llmpipeHomeText.trimmingCharacters(in: .whitespacesAndNewlines) != saved.llmpipeHome { return true }
        if tokenText.trimmingCharacters(in: .whitespacesAndNewlines) != saved.token { return true }
        return false
    }

    private var overlayStateKey: String {
        "\(controller.isBusy)|\(controller.busyMessage ?? "")|\(controller.toastMessage ?? "")|\(controller.errorMessage ?? "")"
    }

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
        .frame(width: 640, height: 468)
        .onAppear {
            if !controller.isInstalled {
                showingSetupWizard = true
            }
            syncDraftFromConfig()
            pulseActive = controller.isRunning
            controller.refreshNow()
            Task { await controller.refreshProviderAuthStatus() }
        }
        .onChange(of: controller.isInstalled) { installed in
            if !installed {
                showingSetupWizard = true
            }
        }
        .onChange(of: controller.isRunning) { running in
            pulseActive = running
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
        .task(id: selectedTab) {
            guard selectedTab == .logs else { return }
            while !Task.isCancelled {
                refreshLogs()
                try? await Task.sleep(for: .seconds(2))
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
                .frame(width: 162)
                .frame(maxHeight: .infinity)
                .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))

            Divider()

            ZStack(alignment: .bottomTrailing) {
                contentPane
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                floatingOverlayStack
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    // MARK: - Floating Toast & Status Overlay (Zero Layout Shift)

    private var floatingOverlayStack: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if controller.isBusy, let busy = controller.busyMessage {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(busy)
                        .font(.caption.weight(.medium))
                        .foregroundColor(.primary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .stroke(Color.primary.opacity(0.10), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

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

            if let error = controller.errorMessage {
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
                .frame(maxWidth: 360, alignment: .leading)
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
        .padding(.bottom, 16)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: overlayStateKey)
    }

    // MARK: - Sidebar

    private var sidebarView: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 9) {
                    Image(nsImage: NSApp.applicationIconImage)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: 28, height: 28)

                    Text("LLMPipe")
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                }

                statusBadgePill
            }
            .padding(.horizontal, 14)
            .padding(.top, 18)
            .padding(.bottom, 16)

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
                        .monospacedDigit()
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
                    .fill(isSelected ? Color.accentColor.opacity(0.13) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var statusBadgePill: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(statusDotColor)
                .frame(width: 6.5, height: 6.5)
            Text(verbatim: statusBadgeText)
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(statusDotColor == .gray ? .secondary : .primary)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(statusDotColor.opacity(0.12))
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

    private var overviewHeadlineText: String {
        switch controller.connectionState {
        case .running(let status):
            return "Running on :\(status.port)"
        case .stopped:
            return "Gateway Stopped"
        case .unauthorized:
            return "Unauthorized on :\(controller.activePort)"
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

    // MARK: - Content Router

    @ViewBuilder
    private var contentPane: some View {
        switch selectedTab {
        case .overview:
            overviewPane
        case .providers:
            providersPane
        case .logs:
            logsPane
        case .settings:
            settingsPane
        }
    }

    // MARK: - Overview Pane

    private var overviewPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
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
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        ZStack {
                            if controller.isRunning {
                                Circle()
                                    .fill(statusDotColor.opacity(0.32))
                                    .frame(width: 9, height: 9)
                                    .scaleEffect(pulseActive ? 2.1 : 1.0)
                                    .opacity(pulseActive ? 0.0 : 0.7)
                                    .animation(
                                        .easeOut(duration: 2.0).repeatForever(autoreverses: false),
                                        value: pulseActive
                                    )
                            }
                            Circle()
                                .fill(statusDotColor)
                                .frame(width: 9, height: 9)
                        }
                        .frame(width: 14, height: 14)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: overviewHeadlineText)
                                .font(.headline)
                                .monospacedDigit()
                            Text("Local OpenAI-compatible gateway")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }

                        Spacer()

                        HStack(spacing: 6) {
                            if controller.isRunning {
                                Button("Stop") {
                                    Task { await controller.stopGateway() }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(controller.isBusy)
                            } else {
                                Button("Start") {
                                    Task { await controller.startGateway() }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(controller.isBusy)
                            }

                            Button("Restart") {
                                Task { await controller.restartGateway() }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(controller.isBusy)

                            Button("Logs") {
                                selectedTab = .logs
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }

                    // Clickable Endpoint Pill
                    Button {
                        copyEndpoint()
                    } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: controller.openAIBaseURL)
                                .font(.system(.callout, design: .monospaced))
                                .monospacedDigit()
                                .foregroundColor(.primary)
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Spacer()

                            HStack(spacing: 4) {
                                Image(systemName: copiedEndpoint ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 11, weight: .medium))
                                Text(copiedEndpoint ? "Copied" : "Copy")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundColor(copiedEndpoint ? .green : .secondary)
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(Color.primary.opacity(0.04))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(
                                    copiedEndpoint ? Color.green.opacity(0.35) : Color.primary.opacity(0.08),
                                    lineWidth: 0.5
                                )
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Click to copy OpenAI-compatible base URL")
                }
                .calmCard()

                // Low-quota inline notice (<= 20%)
                if let entries = controller.currentStatus?.lowQuotaEntries(threshold: 20), !entries.isEmpty {
                    lowQuotaBanner(entries: entries)
                }

                // Quotas Card
                VStack(alignment: .leading, spacing: 8) {
                    Text("QUOTAS")
                        .font(.system(size: 11, weight: .semibold))
                        .tracking(0.5)
                        .foregroundColor(.secondary)

                    VStack(spacing: 0) {
                        quotaRow(provider: .claude, status: controller.currentStatus?.claude)
                        Divider()
                            .opacity(0.5)
                            .padding(.vertical, 11)
                        quotaRow(provider: .codex, status: controller.currentStatus?.codex)
                        Divider()
                            .opacity(0.5)
                            .padding(.vertical, 11)
                        quotaRow(provider: .agy, status: controller.currentStatus?.agy)
                    }
                    .calmCard()
                }
            }
            .padding(22)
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
                .font(.caption.weight(.semibold))
                .foregroundColor(tint)
            Text(verbatim: "Low quota: \(summary)")
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(.primary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(tint.opacity(0.10))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(tint.opacity(0.28), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func quotaRow(provider: BackendProvider, status: BackendStatus?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle()
                    .fill(providerDotColor(for: status))
                    .frame(width: 7, height: 7)

                Text(provider.displayName)
                    .font(.callout.weight(.semibold))

                if let status, status.inUse > 0 {
                    Text(verbatim: "\(status.inUse)/\(status.maxConcurrent) active")
                        .font(.caption2.weight(.medium))
                        .monospacedDigit()
                        .foregroundColor(.accentColor)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.12))
                        .clipShape(Capsule())
                }

                Spacer()

                quotaRowTrailing(provider: provider, status: status)
            }

            if let status, status.installed, status.loggedIn, let quota = status.quota, !quota.isEmpty {
                if quota.groups.count == 1, let group = quota.groups.first {
                    quotaWindowsRow(for: group)
                        .padding(.leading, 15)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(quota.groups) { group in
                            VStack(alignment: .leading, spacing: 4) {
                                if let title = group.title, !title.isEmpty {
                                    Text(title)
                                        .font(.caption2.weight(.medium))
                                        .foregroundColor(.secondary)
                                }
                                quotaWindowsRow(for: group)
                            }
                        }
                    }
                    .padding(.leading, 15)
                }
            }
        }
    }

    @ViewBuilder
    private func quotaRowTrailing(provider: BackendProvider, status: BackendStatus?) -> some View {
        if let status {
            if !status.installed {
                Text("Not installed")
                    .font(.caption)
                    .foregroundColor(.secondary.opacity(0.75))
            } else if !status.loggedIn {
                Button("Connect") {
                    selectedTab = .providers
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            } else if let quota = status.quota, !quota.isEmpty {
                EmptyView()
            } else {
                Text("Ready")
                    .font(.caption.weight(.medium))
                    .foregroundColor(.green)
            }
        } else {
            Text("Offline")
                .font(.caption)
                .foregroundColor(.secondary.opacity(0.75))
        }
    }

    private func quotaWindowsRow(for group: QuotaGroup) -> some View {
        HStack(spacing: 16) {
            if let fiveHour = group.fiveHour {
                quotaWindowMeter(label: "5h", percent: fiveHour.clampedPercent)
            }
            if let weekly = group.weekly {
                quotaWindowMeter(label: "7d", percent: weekly.clampedPercent)
            }
        }
    }

    private func quotaWindowMeter(label: String, percent: Double) -> some View {
        let severity = QuotaSeverity.from(remainingPercent: percent)
        let rounded = Int(floor(percent))
        return HStack(spacing: 8) {
            Text(label)
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .foregroundColor(.secondary)
                .frame(width: 18, alignment: .leading)

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.primary.opacity(0.08))
                    Capsule()
                        .fill(quotaColor(for: percent))
                        .frame(width: max(0, geo.size.width * CGFloat(percent / 100.0)))
                }
            }
            .frame(height: 4)

            Text(verbatim: "\(rounded)%")
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(quotaTextColor(for: severity))
                .frame(width: 34, alignment: .trailing)
        }
        .frame(maxWidth: .infinity)
    }

    private func providerDotColor(for status: BackendStatus?) -> Color {
        guard let status else { return .gray.opacity(0.55) }
        if !status.installed { return .gray.opacity(0.55) }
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
        withAnimation(.easeInOut(duration: 0.15)) {
            copiedEndpoint = true
        }
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.8))
            if !Task.isCancelled {
                withAnimation(.easeInOut(duration: 0.2)) {
                    copiedEndpoint = false
                }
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
            .padding(22)
        }
    }

    private var claudeProviderCard: some View {
        let installed = controller.currentStatus?.claude.installed ?? controller.detectedCLIs.claude
        let configured = controller.hasClaudeToken || (controller.currentStatus?.claude.loggedIn == true)
        let pillState: ProviderPillState = configured
            ? .connected("Token saved ✓")
            : (installed ? .notConnected : .notInstalled)

        return VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                Text("Claude")
                    .font(.headline)

                Text("claude CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                providerStatusPill(pillState)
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
                .controlSize(.regular)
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
        .calmCard()
    }

    private var codexProviderCard: some View {
        let installed = controller.currentStatus?.codex.installed ?? controller.detectedCLIs.codex
        let connected = controller.codexSignedIn || (controller.currentStatus?.codex.loggedIn == true)
        let isSigningIn = controller.signingInProvider == .codex
        let pillState: ProviderPillState = connected
            ? .connected("Connected ✓")
            : (installed ? .notConnected : .notInstalled)

        return VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                Text("Codex")
                    .font(.headline)

                Text("codex CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                providerStatusPill(pillState)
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
                        .disabled(controller.signingInProvider != nil || !installed)
                    } else {
                        Button("Sign in in Browser") {
                            Task { await controller.signInCodex() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil || !installed)
                    }
                }
            }
        }
        .calmCard()
    }

    private var agyProviderCard: some View {
        let installed = controller.currentStatus?.agy.installed ?? controller.detectedCLIs.agy
        let connected = controller.agySignedIn || (controller.currentStatus?.agy.loggedIn == true)
        let isSigningIn = controller.signingInProvider == .agy
        let pillState: ProviderPillState = connected
            ? .connected("Connected ✓")
            : (installed ? .notConnected : .notInstalled)

        return VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                Text("Agy")
                    .font(.headline)

                Text("agy CLI")
                    .font(.caption)
                    .foregroundColor(.secondary)

                Spacer()

                providerStatusPill(pillState)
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
                        .disabled(controller.signingInProvider != nil || !installed)
                    } else {
                        Button("Sign in in Browser") {
                            Task { await controller.signInAgy() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(controller.signingInProvider != nil || !installed)
                    }
                }
            }
        }
        .calmCard()
    }

    private func providerStatusPill(_ state: ProviderPillState) -> some View {
        let text: String
        let fg: Color
        let bg: Color

        switch state {
        case .connected(let label):
            text = label
            fg = .green
            bg = Color.green.opacity(0.13)
        case .notConnected:
            text = "Not connected"
            fg = .secondary
            bg = Color.primary.opacity(0.06)
        case .notInstalled:
            text = "Not installed"
            fg = .secondary.opacity(0.65)
            bg = Color.primary.opacity(0.04)
        }

        return Text(text)
            .font(.caption.weight(.medium))
            .foregroundColor(fg)
            .padding(.horizontal, 8.5)
            .padding(.vertical, 3)
            .background(bg)
            .clipShape(Capsule())
    }

    // MARK: - Logs Pane

    private var logsPane: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Text("Logs")
                    .font(.title3.weight(.semibold))

                Text(verbatim: "\(Self.formatLogBytes(logSizeBytes)) · auto-rotates at 5 MB")
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(Capsule())

                Spacer(minLength: 4)

                HStack(spacing: 6) {
                    Button("Copy") {
                        controller.copyLogText(logText)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(logText.isEmpty)

                    Button("Clear") {
                        controller.clearLog()
                        refreshLogs()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(logText.isEmpty && logSizeBytes == 0)

                    Button("Open File") {
                        controller.openLog()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            Group {
                if logText.isEmpty {
                    VStack(spacing: 6) {
                        Text("No logs yet")
                            .font(.callout)
                            .foregroundColor(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        Text(verbatim: logText)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundColor(.primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.primary.opacity(0.03))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .padding(22)
    }

    private func refreshLogs() {
        let tail = controller.readLogTail()
        logText = tail.text
        logSizeBytes = tail.sizeBytes
    }

    private static func formatLogBytes(_ bytes: UInt64) -> String {
        if bytes < 1024 {
            return "\(bytes) B"
        } else if bytes < 1_048_576 {
            let kb = max(1, Int((Double(bytes) / 1024.0).rounded()))
            return "\(kb) KB"
        } else {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
    }

    // MARK: - Settings Pane

    private var settingsPane: some View {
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

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()
}

private extension View {
    func calmCard(padding: CGFloat = 14) -> some View {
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
