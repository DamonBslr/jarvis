import Foundation

// Mirrors src/shared/types.ts and src/shared/remote.ts in the Jarvis desktop app.

enum Provider: String, Codable, CaseIterable, Sendable {
    case claude, codex, ollama

    var label: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .ollama: "Ollama"
        }
    }
}

enum Autonomy: String, Codable, CaseIterable, Sendable {
    case ask, edit, full

    var label: String {
        switch self {
        case .ask: "Ask first"
        case .edit: "Edit files"
        case .full: "Full access"
        }
    }

    var detail: String {
        switch self {
        case .ask: "Read-only; plans and asks before changing anything"
        case .edit: "May edit files in the workspace"
        case .full: "No sandbox, no prompts"
        }
    }
}

struct RouteDecision: Codable, Hashable, Sendable {
    var modeId: String
    var provider: String
}

struct AutomationRef: Codable, Hashable, Sendable {
    var id: String
    var name: String
}

struct LearnedItem: Codable, Hashable, Sendable {
    var id: Int
    var type: String
    var content: String
}

enum MessagePart: Codable, Hashable, Sendable {
    case text(String)
    case thinking(String)
    case tool(ToolPart)

    struct ToolPart: Codable, Hashable, Sendable {
        var id: String
        var name: String
        var input: String
        var output: String?
        var isError: Bool?
        var done: Bool
    }

    private enum K: String, CodingKey { case type, text }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        switch try c.decode(String.self, forKey: .type) {
        case "thinking": self = .thinking(try c.decode(String.self, forKey: .text))
        case "tool": self = .tool(try ToolPart(from: decoder))
        default: self = .text((try? c.decode(String.self, forKey: .text)) ?? "")
        }
    }

    func encode(to encoder: Encoder) throws {
        switch self {
        case .text(let t):
            var c = encoder.container(keyedBy: K.self)
            try c.encode("text", forKey: .type)
            try c.encode(t, forKey: .text)
        case .thinking(let t):
            var c = encoder.container(keyedBy: K.self)
            try c.encode("thinking", forKey: .type)
            try c.encode(t, forKey: .text)
        case .tool(let p):
            try p.encode(to: encoder)
            var c = encoder.container(keyedBy: K.self)
            try c.encode("tool", forKey: .type)
        }
    }
}

struct ChatMessage: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var role: String
    var parts: [MessagePart]
    var provider: Provider?
    var error: String?
    var costUsd: Double?
    var createdAt: Double
    var route: RouteDecision?
    var learned: [LearnedItem]?
    var automation: AutomationRef?
    var kickoff: String?

    var isUser: Bool { role == "user" }

    var text: String {
        parts.compactMap { if case .text(let t) = $0 { t } else { nil } }.joined()
    }
}

struct Conversation: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var provider: Provider
    var model: String?
    var modeId: String
    var cwd: String
    var autonomy: Autonomy
    var messages: [ChatMessage]
    var updatedAt: Double
    var automationId: String?
}

struct ConversationSummary: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var provider: Provider
    var model: String?
    var modeId: String
    var cwd: String
    var autonomy: Autonomy
    var updatedAt: Double
    var busy: Bool
    var preview: String
    var messages: Int
    var automation: Bool?
}

enum RunOrigin: String, Codable, Sendable {
    case phone, mac, automation
}

struct ConversationSnapshot: Decodable, Sendable {
    struct Live: Decodable, Sendable {
        var runId: String
        var msgId: String
        var seq: Int
        var origin: RunOrigin
    }
    var conv: Conversation
    var live: Live?
    var truncated: Int
}

struct HelloResult: Decodable, Sendable {
    struct ProviderInfo: Decodable, Hashable, Sendable {
        var id: Provider
        var available: Bool
        var version: String?
        var models: [String]?
    }
    struct ModeInfo: Decodable, Hashable, Sendable {
        var id: String
        var name: String
        var description: String
    }
    struct Place: Decodable, Hashable, Sendable {
        var name: String
        var path: String
    }
    var protocol_: Int
    var name: String
    var version: String
    var addresses: [String]
    var providers: [ProviderInfo]
    var modes: [ModeInfo]
    var defaultCwd: String
    var places: [Place]

    enum CodingKeys: String, CodingKey {
        case protocol_ = "protocol", name, version, addresses, providers, modes, defaultCwd, places
    }
}

struct SendResult: Decodable, Sendable {
    var convId: String
    var runId: String
    var msgId: String
    var userMsg: ChatMessage
}

// ---- agent events ----------------------------------------------------------------------------

enum AgentEvent: Decodable, Sendable {
    case session(String)
    case text(String)
    case thinking(String)
    case toolStart(id: String, name: String, input: String)
    case toolEnd(id: String, output: String, isError: Bool)
    case done(costUsd: Double?)
    case error(String)
    case route(RouteDecision)
    case other

    private enum K: String, CodingKey { case kind, sessionId, delta, id, name, input, output, isError, costUsd, message, route }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "session": self = .session(try c.decode(String.self, forKey: .sessionId))
        case "text": self = .text(try c.decode(String.self, forKey: .delta))
        case "thinking": self = .thinking(try c.decode(String.self, forKey: .delta))
        case "tool_start":
            self = .toolStart(id: try c.decode(String.self, forKey: .id), name: try c.decode(String.self, forKey: .name), input: (try? c.decode(String.self, forKey: .input)) ?? "")
        case "tool_end":
            self = .toolEnd(id: try c.decode(String.self, forKey: .id), output: (try? c.decode(String.self, forKey: .output)) ?? "", isError: (try? c.decode(Bool.self, forKey: .isError)) ?? false)
        case "done": self = .done(costUsd: try? c.decode(Double.self, forKey: .costUsd))
        case "error": self = .error((try? c.decode(String.self, forKey: .message)) ?? "Error")
        case "route": self = .route(try c.decode(RouteDecision.self, forKey: .route))
        default: self = .other
        }
    }
}

extension ChatMessage {
    /// Same rules as applyEvent in src/shared/chat.ts.
    func applying(_ ev: AgentEvent) -> ChatMessage {
        var m = self
        switch ev {
        case .text(let d):
            if case .text(let t) = m.parts.last { m.parts[m.parts.count - 1] = .text(t + d) } else { m.parts.append(.text(d)) }
        case .thinking(let d):
            if case .thinking(let t) = m.parts.last { m.parts[m.parts.count - 1] = .thinking(t + d) } else { m.parts.append(.thinking(d)) }
        case .toolStart(let id, let name, let input):
            m.parts.append(.tool(.init(id: id, name: name, input: input, output: nil, isError: nil, done: false)))
        case .toolEnd(let id, let output, let isError):
            m.parts = m.parts.map { p in
                guard case .tool(var t) = p, t.id == id else { return p }
                t.output = output
                t.isError = isError
                t.done = true
                return .tool(t)
            }
        case .error(let msg):
            m.error = m.error.map { "\($0)\n\(msg)" } ?? msg
        case .route(let r):
            m.route = r
        case .done(let cost):
            m.costUsd = cost
            m.parts = m.parts.map { p in
                guard case .tool(var t) = p, !t.done else { return p }
                t.done = true
                return .tool(t)
            }
        case .session, .other:
            break
        }
        return m
    }
}

// ---- approvals ---------------------------------------------------------------------------------

struct AskQuestion: Decodable, Hashable, Sendable {
    struct Option: Decodable, Hashable, Sendable {
        var label: String
        var description: String?
    }
    var question: String
    var header: String?
    var options: [Option]
    var multiSelect: Bool?
    var placeholder: String?
}

struct InputPrompt: Decodable, Hashable, Sendable {
    var kind: String
    var label: String
    var reason: String?
    var placeholder: String?
    var multiline: Bool?
}

struct ConnectOption: Decodable, Hashable, Sendable {
    struct Secret: Decodable, Hashable, Sendable {
        var label: String
        var placeholder: String?
        var createUrl: String?
        var steps: [String]?
    }
    var id: String
    var kind: String
    var label: String
    var action: String
    var url: String
    var secret: Secret?
}

struct ConnectRequest: Decodable, Hashable, Sendable {
    var name: String
    var what: String?
    var note: String?
    var options: [ConnectOption]
    var policy: String?
}

struct SecretUse: Decodable, Hashable, Sendable {
    var label: String
    var command: String
    var cwd: String
}

struct ApprovalRequest: Decodable, Hashable, Identifiable, Sendable {
    var requestId: String
    var runId: String
    var toolName: String
    var input: JSONValue?
    var connect: ConnectRequest?
    var questions: [AskQuestion]?
    var questionsTitle: String?
    var prompt: InputPrompt?
    var secretUse: SecretUse?

    var id: String { requestId }
}

struct PendingApproval: Decodable, Hashable, Identifiable, Sendable {
    var req: ApprovalRequest
    var convId: String?
    var origin: RunOrigin
    var id: String { req.requestId }
}

struct ApprovalDecision: Encodable, Sendable {
    var behavior: String
    var message: String?
    var never: Bool?
    var option: String?
    var policy: String?
    var answers: [String]?
    var value: String?
    var secret: String?

    static let allow = ApprovalDecision(behavior: "allow")
    static func deny(_ message: String? = nil) -> ApprovalDecision { ApprovalDecision(behavior: "deny", message: message) }
}

// ---- wire ---------------------------------------------------------------------------------------

/// Header of every message from the Mac; the rest is decoded by type.
struct Inbound: Decodable {
    var t: String
    var id: String?
    var ok: Bool?
    var error: String?
    var e: String?
}

struct ResultBox<T: Decodable>: Decodable {
    var result: T
}

struct RunStartEvent: Decodable { var convId: String; var runId: String; var msgId: String; var provider: Provider; var origin: RunOrigin }
struct RunEventEvent: Decodable { var convId: String; var runId: String; var msgId: String; var seq: Int; var ev: AgentEvent }
struct RunEndEvent: Decodable { var convId: String; var runId: String }
struct ApprovalClosedEvent: Decodable { var requestId: String }

struct Empty: Codable, Sendable {}
