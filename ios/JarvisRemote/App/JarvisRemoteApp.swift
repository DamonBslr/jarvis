import SwiftUI

@main
struct JarvisRemoteApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .onOpenURL { url in
                    if url.scheme == "jarvis" { model.pair(link: url.absoluteString) }
                }
        }
        .onChange(of: phase) { _, p in
            // iOS ends background connections anyway; reconnect and resync when the app comes back.
            if p == .active { model.foreground() }
            if p == .background { model.background() }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if model.pairing == nil {
                PairingView()
            } else {
                ChatListView()
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .overlay(alignment: .top) { ToastView() }
    }
}

struct ToastView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let t = model.toast {
            Text(t)
                .font(.footnote)
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Theme.raised, in: Capsule())
                .overlay(Capsule().stroke(Theme.line))
                .padding(.top, 6)
                .transition(.move(edge: .top).combined(with: .opacity))
                .task(id: t) {
                    try? await Task.sleep(for: .seconds(3.5))
                    withAnimation { model.toast = nil }
                }
                .onTapGesture { withAnimation { model.toast = nil } }
        }
    }
}
