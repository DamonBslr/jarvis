import SwiftUI

enum ChatRoute: Hashable {
    case chat(String)
    /// The id keeps the same draft across re-renders.
    case new(NewChatOptions, UUID)
}

struct ChatListView: View {
    @Environment(AppModel.self) private var model
    @State private var path: [ChatRoute] = []
    @State private var newChat = false
    @State private var showApproval: PendingApproval?
    @State private var confirmUnpair = false
    @State private var search = ""

    private var working: [ConversationSummary] { filtered.filter(\.busy) }
    private var rest: [ConversationSummary] { filtered.filter { !$0.busy } }
    private var filtered: [ConversationSummary] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return model.chats }
        return model.chats.filter { $0.title.lowercased().contains(q) || $0.preview.lowercased().contains(q) || $0.cwd.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !model.approvals.isEmpty {
                    Section {
                        ForEach(model.approvals) { a in
                            Button { showApproval = a } label: { ApprovalBanner(approval: a, chatTitle: model.chatTitle(a.convId)) }
                        }
                    }
                    .listRowBackground(Theme.accentSoft)
                }
                if !working.isEmpty {
                    Section("Working") {
                        ForEach(working) { c in row(c) }
                    }
                }
                Section(working.isEmpty ? "" : "Recent") {
                    ForEach(rest) { c in row(c) }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .searchable(text: $search, prompt: "Search chats")
            .refreshable {
                if case .connected = model.client?.state { await model.refreshChats() } else { model.client?.reconnect() }
            }
            .overlay { emptyState }
            .navigationTitle(model.hello?.name ?? model.pairing?.macName ?? "Jarvis")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { ConnectionBadge() }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if let h = model.hello {
                            Section("\(h.name) · Jarvis \(h.version)") {
                                ForEach(h.providers, id: \.id) { p in
                                    Label("\(p.id.label) \(p.available ? (p.version ?? "online") : "offline")", systemImage: p.available ? "checkmark.circle" : "xmark.circle")
                                }
                            }
                        }
                        Button("Reconnect", systemImage: "arrow.clockwise") { model.client?.reconnect() }
                        Button("Unpair this phone", systemImage: "iphone.slash", role: .destructive) { confirmUnpair = true }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { newChat = true } label: { Image(systemName: "square.and.pencil") }
                        .disabled(model.hello == nil)
                        .accessibilityLabel("New chat")
                }
            }
            .navigationDestination(for: ChatRoute.self) { route in
                switch route {
                case .chat(let id): ChatView(state: model.state(for: id))
                case .new(let o, let id): ChatView(state: model.draft(id, o))
                }
            }
        }
        .sheet(isPresented: $newChat) {
            NewChatSheet { options in
                newChat = false
                path.append(.new(options, UUID()))
            }
        }
        .sheet(item: $showApproval) { a in
            ApprovalSheet(approval: a, chatTitle: model.chatTitle(a.convId)) {
                showApproval = nil
            } openChat: { id in
                showApproval = nil
                path = [.chat(id)]
            }
        }
        .onChange(of: model.nextApproval?.id) { _, id in
            // New approvals pop up on their own, like on the Mac.
            if showApproval == nil, let a = model.approvals.first(where: { $0.id == id }) { showApproval = a }
        }
        .onChange(of: model.approvals) { _, list in
            if let s = showApproval, !list.contains(where: { $0.id == s.id }) { showApproval = nil }
        }
        .confirmationDialog("Unpair this phone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("Unpair", role: .destructive) { model.unpair() }
        } message: {
            Text("You'll need a new pairing code from your Mac to connect again. Also remove the phone in Jarvis → Settings → Phone.")
        }
    }

    private func row(_ c: ConversationSummary) -> some View {
        NavigationLink(value: ChatRoute.chat(c.id)) { ChatRow(chat: c) }
            .listRowBackground(Theme.panel)
            .swipeActions(edge: .trailing) {
                if !c.busy {
                    Button("Delete", systemImage: "trash", role: .destructive) { Task { await model.delete(convId: c.id) } }
                }
            }
    }

    @ViewBuilder private var emptyState: some View {
        if model.chatsLoaded && model.chats.isEmpty {
            ContentUnavailableView {
                Label("No chats yet", systemImage: "bubble.left.and.bubble.right")
            } description: {
                Text("Start one here; it runs on your Mac.")
            } actions: {
                Button("New chat") { newChat = true }.buttonStyle(.borderedProminent).tint(Theme.accentFill)
            }
        } else if !model.chatsLoaded {
            switch model.client?.state {
            case .failed(let msg):
                ContentUnavailableView {
                    Label("Can't reach your Mac", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(msg)
                } actions: {
                    Button("Try again") { model.client?.reconnect() }
                }
            case .unauthorized:
                ContentUnavailableView {
                    Label("This phone was removed", systemImage: "iphone.slash")
                } description: {
                    Text("Pair it again from Jarvis → Settings → Phone on your Mac.")
                } actions: {
                    Button("Pair again") { model.unpair() }
                }
            default:
                ProgressView("Connecting to \(model.pairing?.macName ?? "your Mac")…")
                    .foregroundStyle(Theme.muted)
            }
        }
    }
}

struct ChatRow: View {
    let chat: ConversationSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                if chat.busy {
                    ProgressView().controlSize(.mini).tint(Theme.accent)
                } else if chat.automation == true {
                    Image(systemName: "bolt.fill").font(.caption2).foregroundStyle(Theme.accent)
                }
                Text(chat.title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(relativeTime(chat.updatedAt))
                    .font(.caption)
                    .foregroundStyle(Theme.faint)
            }
            if !chat.preview.isEmpty {
                Text(chat.preview)
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
            }
            HStack(spacing: 6) {
                Circle().fill(Theme.provider(chat.provider)).frame(width: 6, height: 6)
                Text(chat.provider.label)
                Text("·")
                Image(systemName: "folder").imageScale(.small)
                Text(folderName(chat.cwd)).lineLimit(1)
            }
            .font(.caption)
            .foregroundStyle(Theme.faint)
        }
        .padding(.vertical, 3)
    }
}

struct ConnectionBadge: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let (color, text): (Color, String) = switch model.client?.state {
        case .connected(let r): (Theme.ok, r.label)
        case .connecting, .idle, nil: (Theme.warn, "Connecting")
        case .failed: (Theme.err, "Offline")
        case .unauthorized: (Theme.err, "Unpaired")
        }
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.caption.weight(.medium)).foregroundStyle(Theme.muted)
        }
        .fixedSize()
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Connection: \(text)")
    }
}

struct ApprovalBanner: View {
    let approval: PendingApproval
    let chatTitle: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: approval.req.questions != nil || approval.req.prompt != nil ? "questionmark.bubble.fill" : "hand.raised.fill")
                .foregroundStyle(Theme.accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(approvalTitle(approval.req))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                if let t = chatTitle {
                    Text(t).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                }
            }
            Spacer()
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(Theme.faint)
        }
    }
}

struct NewChatSheet: View {
    var start: (NewChatOptions) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var cwd = ""
    @State private var provider: Provider?
    @State private var autonomy: Autonomy = .edit

    var body: some View {
        NavigationStack {
            Form {
                Section("Workspace") {
                    Picker("Folder", selection: $cwd) {
                        ForEach(model.hello?.places ?? [], id: \.path) { p in
                            VStack(alignment: .leading) {
                                Text(p.name)
                                Text(p.path).font(.caption).foregroundStyle(Theme.faint)
                            }
                            .tag(p.path)
                        }
                    }
                    .pickerStyle(.navigationLink)
                }
                Section {
                    Picker("Engine", selection: $provider) {
                        Text("Auto").tag(Provider?.none)
                        ForEach(model.hello?.providers.filter(\.available) ?? [], id: \.id) { p in
                            Text(p.id.label).tag(Optional(p.id))
                        }
                    }
                } footer: {
                    Text("Auto picks the mode and engine from your first message, like on the Mac.")
                }
                Section {
                    Picker("Autonomy", selection: $autonomy) {
                        ForEach(Autonomy.allCases, id: \.self) { a in Text(a.label).tag(a) }
                    }
                } footer: {
                    Text(autonomy.detail)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle("New chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Start") { start(NewChatOptions(cwd: cwd, provider: provider, autonomy: autonomy)) }
                        .disabled(cwd.isEmpty)
                }
            }
            .onAppear {
                if cwd.isEmpty { cwd = model.hello?.places.first?.path ?? model.hello?.defaultCwd ?? "" }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
