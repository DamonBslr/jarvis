import SwiftUI

/// One line for an approval, like describe() in ApprovalDialog.tsx.
func approvalTitle(_ r: ApprovalRequest) -> String {
    if r.questions != nil { return r.questionsTitle ?? "Jarvis has a question" }
    if let p = r.prompt { return p.label }
    if let c = r.connect { return "Connect \(c.name)" }
    if let s = r.secretUse { return "Use \(s.label)" }
    let name = r.toolName.replacingOccurrences(of: "mcp__jarvis__", with: "jarvis.").replacingOccurrences(of: "mcp__", with: "")
    if r.input?["command"]?.string != nil { return "\(name): run a command" }
    if let f = r.input?["file_path"]?.string { return "\(name): \(folderName(f))" }
    if let u = r.input?["url"]?.string { return "\(name): \(u)" }
    return name
}

struct ApprovalSheet: View {
    let approval: PendingApproval
    let chatTitle: String?
    var close: () -> Void
    var openChat: (String) -> Void
    @Environment(AppModel.self) private var model

    private var req: ApprovalRequest { approval.req }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    if let qs = req.questions {
                        QuestionsForm(questions: qs) { answers in decide(ApprovalDecision(behavior: "allow", answers: answers)) }
                    } else if let p = req.prompt {
                        InputForm(prompt: p) { v in decide(ApprovalDecision(behavior: "allow", value: v)) }
                    } else if let c = req.connect {
                        ConnectForm(connect: c, reason: req.input?["reason"]?.string) { d in decide(d) }
                    } else {
                        ToolApproval(req: req) { allow in decide(allow ? .allow : .deny("Denied from the phone")) }
                    }
                }
                .padding(20)
            }
            .background(Theme.bg)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Later") {
                        model.deferred.insert(approval.id)
                        close()
                    }
                }
                if let id = approval.convId {
                    ToolbarItem(placement: .primaryAction) {
                        Button("Open chat") {
                            model.deferred.insert(approval.id)
                            openChat(id)
                        }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(false)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: approval.origin == .phone ? "iphone" : "desktopcomputer")
                Text(chatTitle ?? (approval.origin == .phone ? "From this phone" : "On your Mac"))
                    .lineLimit(1)
            }
            .font(.caption)
            .foregroundStyle(Theme.muted)
            Text(approvalTitle(req))
                .font(.title3.weight(.semibold))
                .foregroundStyle(Theme.text)
        }
    }

    private func decide(_ d: ApprovalDecision) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await model.respond(approval, d) }
        close()
    }
}

private struct ToolApproval: View {
    let req: ApprovalRequest
    var decide: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let s = req.secretUse {
                Text("Run this command with \(s.label). The secret is passed in by your Mac; the agent never sees it.")
                    .font(.callout)
                    .foregroundStyle(Theme.muted)
                CodeBlock(code: s.command)
                Text(s.cwd).font(.caption.monospaced()).foregroundStyle(Theme.faint)
            } else if let cmd = req.input?["command"]?.string {
                CodeBlock(code: cmd)
                if let d = req.input?["description"]?.string { Text(d).font(.callout).foregroundStyle(Theme.muted) }
            } else if let input = req.input {
                CodeBlock(code: input.pretty)
            }
            HStack(spacing: 12) {
                Button { decide(false) } label: {
                    Text("Deny").frame(maxWidth: .infinity).padding(.vertical, 10)
                }
                .buttonStyle(.bordered)
                .tint(Theme.err)
                Button { decide(true) } label: {
                    Text("Allow").font(.body.weight(.semibold)).frame(maxWidth: .infinity).padding(.vertical, 10)
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.accentFill)
            }
        }
    }
}

private struct QuestionsForm: View {
    let questions: [AskQuestion]
    var submit: ([String]) -> Void
    @State private var picked: [[String]]
    @State private var other: [String]

    init(questions: [AskQuestion], submit: @escaping ([String]) -> Void) {
        self.questions = questions
        self.submit = submit
        _picked = State(initialValue: Array(repeating: [], count: questions.count))
        _other = State(initialValue: Array(repeating: "", count: questions.count))
    }

    /// Same format as answerText in QuestionDialog.tsx.
    private func answer(_ i: Int) -> String {
        let o = other[i].trimmingCharacters(in: .whitespacesAndNewlines)
        if questions[i].multiSelect != true { return o.isEmpty ? (picked[i].first ?? "") : o }
        return (picked[i] + (o.isEmpty ? [] : [o])).joined(separator: ", ")
    }

    private var ready: Bool { questions.indices.allSatisfy { !answer($0).isEmpty } }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            ForEach(Array(questions.enumerated()), id: \.offset) { i, q in
                VStack(alignment: .leading, spacing: 10) {
                    if let h = q.header {
                        Text(h.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(Theme.accent)
                    }
                    Text(q.question).font(.body.weight(.medium)).foregroundStyle(Theme.text)
                    ForEach(q.options, id: \.label) { o in
                        let on = picked[i].contains(o.label)
                        Button {
                            if q.multiSelect == true {
                                if on { picked[i].removeAll { $0 == o.label } } else { picked[i].append(o.label) }
                            } else {
                                picked[i] = on ? [] : [o.label]
                                other[i] = ""
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: q.multiSelect == true ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                                    .foregroundStyle(on ? Theme.accent : Theme.faint)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(o.label).foregroundStyle(Theme.text)
                                    if let d = o.description, !d.isEmpty { Text(d).font(.caption).foregroundStyle(Theme.muted) }
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(12)
                            .background(on ? Theme.accentSoft : Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(on ? Theme.accent.opacity(0.4) : Theme.line))
                        }
                        .buttonStyle(.plain)
                    }
                    TextField(q.options.isEmpty ? (q.placeholder ?? "Your answer") : "Or type your own answer", text: $other[i], axis: .vertical)
                        .lineLimit(1...5)
                        .padding(12)
                        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .onChange(of: other[i]) { _, v in
                            if q.multiSelect != true, !v.isEmpty { picked[i] = [] }
                        }
                }
            }
            Button {
                submit(questions.indices.map(answer))
            } label: {
                Text("Send answers").font(.body.weight(.semibold)).frame(maxWidth: .infinity).padding(.vertical, 10)
            }
            .buttonStyle(.borderedProminent)
            .tint(Theme.accentFill)
            .disabled(!ready)
        }
    }
}

private struct InputForm: View {
    let prompt: InputPrompt
    var submit: (String) -> Void
    @State private var value = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let r = prompt.reason { Text(r).font(.callout).foregroundStyle(Theme.muted) }
            Group {
                if prompt.kind == "secret" {
                    SecureField(prompt.placeholder ?? prompt.label, text: $value)
                } else {
                    TextField(prompt.placeholder ?? prompt.label, text: $value, axis: prompt.multiline == true ? .vertical : .horizontal)
                        .keyboardType(prompt.kind == "number" ? .decimalPad : .default)
                }
            }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .padding(12)
            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            if prompt.kind == "secret" {
                Label("Goes to your Mac's keychain. The agent never sees it.", systemImage: "lock.fill")
                    .font(.caption)
                    .foregroundStyle(Theme.faint)
            }
            Button {
                submit(prompt.kind == "number" ? value.trimmingCharacters(in: .whitespaces) : value)
            } label: {
                Text("Send").font(.body.weight(.semibold)).frame(maxWidth: .infinity).padding(.vertical, 10)
            }
            .buttonStyle(.borderedProminent)
            .tint(Theme.accentFill)
            .disabled(value.trimmingCharacters(in: .whitespaces).isEmpty)
        }
    }
}

private struct ConnectForm: View {
    let connect: ConnectRequest
    let reason: String?
    var decide: (ApprovalDecision) -> Void
    @State private var picked: String?
    @State private var secret = ""

    private var option: ConnectOption? { connect.options.first { $0.id == picked } ?? connect.options.first }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let r = reason ?? connect.what { Text(r).font(.callout).foregroundStyle(Theme.muted) }
            if let n = connect.note { Text(n).font(.caption).foregroundStyle(Theme.warn) }
            if connect.options.count > 1 {
                Picker("How", selection: Binding(get: { option?.id ?? "" }, set: { picked = $0 })) {
                    ForEach(connect.options, id: \.id) { o in Text(o.label).tag(o.id) }
                }
                .pickerStyle(.segmented)
            }
            if let o = option {
                Text(o.action).font(.footnote).foregroundStyle(Theme.text2)
                if let s = o.secret {
                    SecureField(s.placeholder ?? s.label, text: $secret)
                        .padding(12)
                        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    if let url = s.createUrl.flatMap(URL.init(string:)) {
                        Link("Create a key", destination: url).font(.footnote)
                    }
                } else if o.kind == "oauth" || o.kind == "browser" {
                    Label("Sign-in opens in the browser on your Mac.", systemImage: "desktopcomputer")
                        .font(.caption)
                        .foregroundStyle(Theme.faint)
                }
            }
            HStack(spacing: 12) {
                Button("Not now") { decide(.deny()) }
                    .buttonStyle(.bordered)
                Button {
                    guard let o = option else { return }
                    decide(ApprovalDecision(behavior: "allow", option: o.id, policy: connect.policy, secret: o.secret != nil ? secret : nil))
                } label: {
                    Text("Connect").font(.body.weight(.semibold)).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.accentFill)
                .disabled(option == nil || (option?.secret != nil && secret.trimmingCharacters(in: .whitespaces).isEmpty))
            }
        }
    }
}
