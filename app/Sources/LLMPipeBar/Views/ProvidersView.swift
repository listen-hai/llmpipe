import SwiftUI

struct ProvidersView: View {
    @ObservedObject var controller: GatewayController

    private enum ProviderPillState {
        case connected(String)
        case notConnected
        case notInstalled
    }

    @State private var claudeTokenDraft: String = ""

    var body: some View {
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
        .onAppear {
            controller.loadConfig()
            Task { await controller.refreshProviderAuthStatus() }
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
}
