import Foundation
import UIKit

/// Where and how a new chat starts.
struct NewChatOptions: Hashable, Sendable {
    var cwd: String
    var provider: Provider?
    var autonomy: Autonomy
}

/// One chat as the phone shows it: the Mac's snapshot plus the live stream on top.
@Observable
final class ChatState: Identifiable {
    let id = UUID()
    /// nil until a new chat's first message is sent.
    private(set) var convId: String?
    var options: NewChatOptions?
    var conv: Conversation?
    var truncated = 0
    /// The run streaming into this chat, and how far the stream got.
    var live: (runId: String, msgId: String, seq: Int, origin: RunOrigin)?
    var loading = false
    var sending = false
    var error: String?

    init(convId: String) { self.convId = convId }
    init(options: NewChatOptions) { self.options = options }

    var busy: Bool { live != nil || sending }

    func attach(convId: String) { self.convId = convId }

    func apply(_ s: ConversationSnapshot) {
        conv = s.conv
        truncated = s.truncated
        live = s.live.map { ($0.runId, $0.msgId, $0.seq, $0.origin) }
    }

    func apply(_ e: RunEventEvent) {
        guard let l = live, l.runId == e.runId, e.seq > l.seq, var c = conv else { return }
        live = (l.runId, l.msgId, e.seq, l.origin)
        if let i = c.messages.lastIndex(where: { $0.id == e.msgId }) {
            c.messages[i] = c.messages[i].applying(e.ev)
            conv = c
        }
    }
}

@Observable
final class AppModel {
    private(set) var pairing: Pairing?
    private(set) var client: RemoteClient?
    private(set) var hello: HelloResult?
    private(set) var chats: [ConversationSummary] = []
    private(set) var chatsLoaded = false
    private(set) var approvals: [PendingApproval] = []
    /// Approvals the user put off ("Later"); they stay in the banner.
    var deferred: Set<String> = []
    var pairingError: String?
    var toast: String?

    /// Chats currently on screen get live updates.
    private var open: [String: ChatState] = [:]

    init() {
        if let p = PairingStore.load() { connect(p) }
    }

    // ---- pairing ---------------------------------------------------------------------------

    func pair(link: String) {
        do {
            let p = try Pairing(link: link)
            pairingError = nil
            PairingStore.save(p)
            connect(p)
        } catch {
            pairingError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func unpair() {
        client?.stop()
        client = nil
        pairing = nil
        hello = nil
        chats = []
        chatsLoaded = false
        approvals = []
        open = [:]
        PairingStore.clear()
    }

    private func connect(_ p: Pairing) {
        client?.stop()
        pairing = p
        let c = RemoteClient(pairing: p)
        c.onConnected = { [weak self] in Task { await self?.connected() } }
        c.onEvent = { [weak self] name, data in self?.event(name, data) }
        client = c
        c.start()
    }

    func foreground() { client?.start() }
    func background() { client?.stop() }

    private func connected() async {
        guard let c = client else { return }
        do {
            let h: HelloResult = try await c.call("hello", ["deviceName": UIDevice.current.name])
            hello = h
            c.updateAddresses(h.addresses)
            await refreshChats()
            approvals = try await c.call("approvals.pending")
            for s in open.values { await load(s) }
        } catch {
            toast = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    // ---- chats -----------------------------------------------------------------------------

    func refreshChats() async {
        guard let c = client else { return }
        do {
            chats = try await c.call("conversations.list")
            chatsLoaded = true
        } catch {
            if chatsLoaded { toast = (error as? LocalizedError)?.errorDescription }
        }
    }

    func state(for convId: String) -> ChatState {
        if let s = open[convId] { return s }
        let s = ChatState(convId: convId)
        open[convId] = s
        return s
    }

    private var drafts: [UUID: ChatState] = [:]

    /// A new chat's state, kept by id so the screen doesn't lose it when SwiftUI rebuilds the destination.
    func draft(_ id: UUID, _ options: NewChatOptions) -> ChatState {
        if let s = drafts[id] { return s }
        let s = ChatState(options: options)
        drafts[id] = s
        return s
    }

    func load(_ s: ChatState) async {
        guard let id = s.convId, let c = client else { return }
        open[id] = s
        s.loading = s.conv == nil
        defer { s.loading = false }
        do {
            let snap: ConversationSnapshot = try await c.call("conversations.get", ["id": id])
            s.apply(snap)
            s.error = nil
        } catch {
            s.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    struct SendParams: Encodable {
        struct Create: Encodable {
            var cwd: String
            var provider: Provider?
            var autonomy: Autonomy
        }
        var convId: String?
        var create: Create?
        var text: String
    }

    func send(_ text: String, in s: ChatState) async -> Bool {
        guard let c = client, !s.busy else { return false }
        s.sending = true
        defer { s.sending = false }
        let create = s.convId == nil ? s.options.map { SendParams.Create(cwd: $0.cwd, provider: $0.provider, autonomy: $0.autonomy) } : nil
        do {
            let r: SendResult = try await c.call("send", SendParams(convId: s.convId, create: create, text: text), timeout: 45)
            if s.convId == nil {
                s.attach(convId: r.convId)
                open[r.convId] = s
            }
            // Show the turn right away; the snapshot fills in the rest.
            if var conv = s.conv {
                conv.messages.append(r.userMsg)
                conv.messages.append(ChatMessage(id: r.msgId, role: "assistant", parts: [], createdAt: Date().timeIntervalSince1970 * 1000))
                s.conv = conv
            }
            await load(s)
            return true
        } catch {
            s.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    func cancel(_ s: ChatState) async {
        guard let id = s.convId, let c = client else { return }
        let _: JSONValue? = try? await c.call("cancel", ["convId": id])
    }

    struct UpdateParams: Encodable {
        var id: String
        var title: String?
        var autonomy: Autonomy?
    }

    func update(_ s: ChatState, title: String? = nil, autonomy: Autonomy? = nil) async {
        guard let id = s.convId, let c = client else {
            if let a = autonomy { s.options?.autonomy = a }
            return
        }
        do {
            let _: ConversationSummary = try await c.call("conversations.update", UpdateParams(id: id, title: title, autonomy: autonomy))
            await load(s)
        } catch {
            toast = (error as? LocalizedError)?.errorDescription
        }
    }

    func delete(convId: String) async {
        guard let c = client else { return }
        do {
            let _: JSONValue = try await c.call("conversations.delete", ["id": convId])
            chats.removeAll { $0.id == convId }
            open[convId] = nil
        } catch {
            toast = (error as? LocalizedError)?.errorDescription
        }
    }

    // ---- approvals ---------------------------------------------------------------------------

    /// The next approval to show as a sheet (not put off).
    var nextApproval: PendingApproval? { approvals.first { !deferred.contains($0.id) } }

    func respond(_ a: PendingApproval, _ d: ApprovalDecision) async {
        guard let c = client else { return }
        struct P: Encodable { var requestId: String; var decision: ApprovalDecision }
        approvals.removeAll { $0.id == a.id }
        do {
            let _: JSONValue = try await c.call("approval.respond", P(requestId: a.id, decision: d))
        } catch {
            toast = (error as? LocalizedError)?.errorDescription
        }
    }

    func chatTitle(_ convId: String?) -> String? {
        guard let convId else { return nil }
        return chats.first { $0.id == convId }?.title ?? open[convId]?.conv?.title
    }

    // ---- events ------------------------------------------------------------------------------

    private var listRefresh: Task<Void, Never>?

    private func refreshSoon() {
        listRefresh?.cancel()
        listRefresh = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            await refreshChats()
            for s in open.values where s.live == nil && !s.sending { await load(s) }
        }
    }

    private func setBusy(_ convId: String, _ busy: Bool) {
        if let i = chats.firstIndex(where: { $0.id == convId }) {
            chats[i].busy = busy
            if busy { chats[i].updatedAt = Date().timeIntervalSince1970 * 1000 }
        }
    }

    private func event(_ name: String, _ data: Data) {
        let dec = JSONDecoder()
        switch name {
        case "run.start":
            guard let e = try? dec.decode(RunStartEvent.self, from: data) else { return }
            if chats.contains(where: { $0.id == e.convId }) { setBusy(e.convId, true) } else { refreshSoon() }
            if let s = open[e.convId] { Task { await load(s) } }
        case "run.event":
            guard let e = try? dec.decode(RunEventEvent.self, from: data) else { return }
            open[e.convId]?.apply(e)
        case "run.end":
            guard let e = try? dec.decode(RunEndEvent.self, from: data) else { return }
            setBusy(e.convId, false)
            if let s = open[e.convId] {
                if s.live?.runId == e.runId { s.live = nil }
                Task { await load(s) }
            }
        case "convs.changed":
            refreshSoon()
        case "approval":
            guard let a = try? dec.decode(PendingApproval.self, from: data), !approvals.contains(where: { $0.id == a.id }) else { return }
            approvals.append(a)
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "approval.closed":
            guard let e = try? dec.decode(ApprovalClosedEvent.self, from: data) else { return }
            approvals.removeAll { $0.id == e.requestId }
            deferred.remove(e.requestId)
        default:
            break
        }
    }
}
