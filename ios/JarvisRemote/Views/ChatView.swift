import SwiftUI

struct ChatView: View {
    @Bindable var state: ChatState
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ""
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmDelete = false
    @FocusState private var focused: Bool

    private var title: String {
        state.conv?.title ?? (state.convId == nil ? "New chat" : model.chatTitle(state.convId) ?? "Chat")
    }

    private var subtitle: String {
        if let c = state.conv { return "\(c.provider.label) · \(folderName(c.cwd))" }
        if let o = state.options { return "\(o.provider?.label ?? "Auto") · \(folderName(o.cwd))" }
        return ""
    }

    private var autonomy: Autonomy { state.conv?.autonomy ?? state.options?.autonomy ?? .edit }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                if state.truncated > 0 {
                    Text("\(state.truncated) earlier messages are on your Mac")
                        .font(.caption)
                        .foregroundStyle(Theme.faint)
                        .frame(maxWidth: .infinity)
                }
                if let c = state.conv {
                    ForEach(c.messages) { m in
                        MessageRow(message: m, streaming: state.live?.msgId == m.id)
                            .id(m.id)
                    }
                } else if state.convId == nil {
                    newChatHint
                }
                if let e = state.error {
                    Label(e, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(Theme.err)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.bg)
        .overlay {
            if state.loading { ProgressView().tint(Theme.accent) }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                    if !subtitle.isEmpty {
                        Text(subtitle).font(.caption2).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) { menu }
        }
        .task(id: state.convId) {
            if state.convId != nil { await model.load(state) }
        }
        .alert("Rename chat", isPresented: $renaming) {
            TextField("Title", text: $newTitle)
            Button("Save") { Task { await model.update(state, title: newTitle) } }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Delete this chat on your Mac?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                if let id = state.convId { Task { await model.delete(convId: id) } }
                dismiss()
            }
        }
    }

    private var newChatHint: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("What should Jarvis do?")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Theme.text)
            Text("It runs on your Mac in \(folderName(state.options?.cwd ?? "")) and keeps going if you close the app.")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        }
        .padding(.top, 40)
    }

    private var menu: some View {
        Menu {
            Picker("Autonomy", selection: Binding(get: { autonomy }, set: { a in Task { await model.update(state, autonomy: a) } })) {
                ForEach(Autonomy.allCases, id: \.self) { a in
                    Label(a.label, systemImage: a == .ask ? "eye" : a == .edit ? "pencil" : "bolt").tag(a)
                }
            }
            .pickerStyle(.menu)
            if state.convId != nil {
                Button("Rename", systemImage: "pencil") {
                    newTitle = state.conv?.title ?? ""
                    renaming = true
                }
                Button("Delete", systemImage: "trash", role: .destructive) { confirmDelete = true }
                    .disabled(state.busy)
            }
        } label: {
            Image(systemName: "slider.horizontal.3")
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField(state.busy ? "Jarvis is working…" : "Message Jarvis", text: $draft, axis: .vertical)
                .lineLimit(1...8)
                .focused($focused)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Theme.line))
            if state.live != nil {
                Button {
                    Task { await model.cancel(state) }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.body.weight(.bold))
                        .frame(width: 40, height: 40)
                        .background(Theme.raised, in: Circle())
                        .foregroundStyle(Theme.text)
                }
                .accessibilityLabel("Stop")
            } else {
                Button(action: send) {
                    Group {
                        if state.sending { ProgressView().tint(.white) } else { Image(systemName: "arrow.up").font(.body.weight(.bold)) }
                    }
                    .frame(width: 40, height: 40)
                    .background(canSend ? Theme.accentFill : Theme.raised, in: Circle())
                    .foregroundStyle(canSend ? .white : Theme.faint)
                }
                .disabled(!canSend)
                .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.bar)
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !state.busy && model.client?.route != nil
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task {
            if !(await model.send(text, in: state)) { draft = text }
        }
    }
}

// ---- messages ------------------------------------------------------------------------------

struct MessageRow: View {
    let message: ChatMessage
    let streaming: Bool

    var body: some View {
        if message.isUser {
            userTurn
        } else {
            assistantTurn
        }
    }

    @ViewBuilder private var userTurn: some View {
        if let k = message.kickoff {
            Text(k)
                .font(.footnote)
                .foregroundStyle(Theme.faint)
                .frame(maxWidth: .infinity)
        } else {
            VStack(alignment: .trailing, spacing: 4) {
                if let a = message.automation {
                    Label(a.name, systemImage: "bolt.fill").font(.caption).foregroundStyle(Theme.accent)
                }
                Text(message.text)
                    .font(.body)
                    .foregroundStyle(Theme.text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Theme.raised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .lineLimit(message.automation != nil ? 6 : nil)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 48)
        }
    }

    private var assistantTurn: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(message.parts.enumerated()), id: \.offset) { _, part in
                switch part {
                case .text(let t):
                    MarkdownView(text: t)
                case .thinking(let t):
                    ThinkingView(text: t)
                case .tool(let tool):
                    ToolRow(tool: tool)
                }
            }
            if streaming && message.parts.isEmpty {
                WorkingDots()
            }
            if let e = message.error {
                Text(e)
                    .font(.footnote)
                    .foregroundStyle(Theme.err)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.err.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            if let learned = message.learned, !learned.isEmpty {
                Label("Remembered \(learned.count == 1 ? learned[0].content : "\(learned.count) things")", systemImage: "brain")
                    .font(.caption)
                    .foregroundStyle(Theme.faint)
                    .lineLimit(2)
            }
            if streaming && !message.parts.isEmpty {
                WorkingDots()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct WorkingDots: View {
    var body: some View {
        TimelineView(.animation(minimumInterval: 0.25)) { ctx in
            let n = Int(ctx.date.timeIntervalSinceReferenceDate * 4) % 4
            HStack(spacing: 5) {
                ForEach(0..<3) { i in
                    Circle()
                        .fill(Theme.accent.opacity(i < n ? 0.9 : 0.25))
                        .frame(width: 6, height: 6)
                }
            }
        }
        .accessibilityLabel("Working")
        .padding(.vertical, 4)
    }
}

struct ThinkingView: View {
    let text: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy) { open.toggle() }
            } label: {
                Label(open ? "Hide reasoning" : "Show reasoning", systemImage: "sparkles")
                    .font(.caption)
                    .foregroundStyle(Theme.faint)
            }
            if open {
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .textSelection(.enabled)
            }
        }
    }
}

struct ToolRow: View {
    let tool: MessagePart.ToolPart
    @State private var open = false

    private var name: String {
        tool.name.replacingOccurrences(of: #"^mcp__\w+?__"#, with: "", options: .regularExpression)
    }

    private var icon: String {
        let n = name.lowercased()
        if n.contains("bash") || n.contains("shell") || n.contains("exec") || n.contains("command") { return "terminal" }
        if n.contains("edit") || n.contains("write") || n.contains("patch") { return "pencil" }
        if n.contains("read") || n.contains("file") { return "doc.text" }
        if n.contains("grep") || n.contains("glob") || n.contains("search") || n.contains("find") { return "magnifyingglass" }
        if n.contains("web") || n.contains("fetch") || n.contains("browser") { return "globe" }
        if n.contains("todo") { return "checklist" }
        return "wrench.and.screwdriver"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.snappy) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: icon).font(.caption).foregroundStyle(Theme.muted).frame(width: 16)
                    Text(name).font(.caption.weight(.semibold)).foregroundStyle(Theme.text2)
                    Text(summarize(tool.input)).font(.caption.monospaced()).foregroundStyle(Theme.faint).lineLimit(1)
                    Spacer(minLength: 4)
                    if !tool.done {
                        ProgressView().controlSize(.mini)
                    } else {
                        Circle().fill(tool.isError == true ? Theme.err : Theme.ok).frame(width: 6, height: 6)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(Theme.faint)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    CodeBlock(code: tool.input)
                    if let out = tool.output, !out.isEmpty {
                        CodeBlock(code: out, tint: tool.isError == true ? Theme.err : nil)
                    }
                }
                .padding([.horizontal, .bottom], 8)
            }
        }
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.line))
    }

    /// Same idea as summarizeInput in MessageView.tsx: the one field that says what the call does.
    private func summarize(_ input: String) -> String {
        if let data = input.data(using: .utf8), let obj = try? JSONDecoder().decode(JSONValue.self, from: data) {
            for k in ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"] {
                if let s = obj[k]?.string { return s }
            }
        }
        return input.split(separator: "\n").first.map(String.init) ?? ""
    }
}
