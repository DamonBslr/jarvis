import Foundation

enum RemoteError: LocalizedError {
    case notConnected
    case timeout
    case unauthorized
    case macOffline
    case server(String)
    case http(Int)

    var errorDescription: String? {
        switch self {
        case .notConnected: "Not connected to your Mac."
        case .timeout: "Your Mac didn't answer in time."
        case .unauthorized: "This phone was removed on your Mac. Pair it again."
        case .macOffline: "Jarvis isn't connected to the relay. Is your Mac awake?"
        case .server(let m): m
        case .http(let c): "Connection failed (HTTP \(c))."
        }
    }
}

/// How the phone reaches the Mac right now.
enum RemoteRoute: Equatable, Sendable {
    case direct(String)
    case relay(String)

    var base: String {
        switch self {
        case .direct(let b), .relay(let b): b
        }
    }

    var label: String {
        switch self {
        case .direct(let b):
            let host = URL(string: b)?.host() ?? b
            return host.hasPrefix("100.") || host.hasSuffix(".ts.net") ? "Tailscale" : "Direct"
        case .relay: return "Relay"
        }
    }
}

/// One encrypted channel to the paired Mac: an event stream down, POSTs up, replies matched by id.
/// Tries the Mac's own addresses first (same Wi-Fi, Tailscale), then the relay.
@Observable
final class RemoteClient {
    enum State: Equatable {
        case idle
        case connecting
        case connected(RemoteRoute)
        case failed(String)
        case unauthorized
    }

    private(set) var state: State = .idle
    private(set) var pairing: Pairing

    /// Called on every (re)connect, after the stream is open.
    var onConnected: (() -> Void)?
    /// Events from the Mac: name and the whole decrypted message.
    var onEvent: ((String, Data) -> Void)?

    private var loopTask: Task<Void, Never>?
    private var pending: [String: CheckedContinuation<Data, Error>] = [:]
    private let session: URLSession

    init(pairing: Pairing) {
        self.pairing = pairing
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 70 // the stream pings every 20 s; this long silent means it's dead
        cfg.timeoutIntervalForResource = 7 * 24 * 3600
        cfg.waitsForConnectivity = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg)
    }

    var route: RemoteRoute? {
        if case .connected(let r) = state { return r }
        return nil
    }

    func updateAddresses(_ addresses: [String]) {
        guard !addresses.isEmpty, addresses != pairing.addresses else { return }
        pairing.addresses = addresses
        PairingStore.save(pairing)
    }

    func start() {
        guard loopTask == nil else { return }
        loopTask = Task { [weak self] in await self?.loop() }
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
        failAll(RemoteError.notConnected)
        state = .idle
    }

    /// Reconnect now (pull to refresh, network changed).
    func reconnect() {
        stop()
        start()
    }

    // ---- connection loop -------------------------------------------------------------------

    private func loop() async {
        var backoff: Double = 1
        while !Task.isCancelled {
            if case .connected = state {} else { state = .connecting }
            guard let route = await pickRoute() else {
                state = .failed(pairing.relay == nil
                    ? "Can't reach \(pairing.macName). Same Wi-Fi (or Tailscale) and Jarvis running?"
                    : "Can't reach \(pairing.macName) directly or through the relay.")
                try? await Task.sleep(for: .seconds(backoff))
                backoff = min(backoff * 2, 15)
                continue
            }
            do {
                try await stream(route)
                backoff = 1
            } catch is CancellationError {
                break
            } catch RemoteError.unauthorized {
                state = .unauthorized
                failAll(RemoteError.unauthorized)
                loopTask = nil
                return
            } catch {
                if Task.isCancelled { break }
                state = .failed((error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
            }
            failAll(RemoteError.notConnected)
            try? await Task.sleep(for: .seconds(backoff))
            backoff = min(backoff * 2, 15)
        }
    }

    private func pickRoute() async -> RemoteRoute? {
        let addrs = pairing.addresses
        let found: String? = await withTaskGroup(of: String?.self) { group in
            for a in addrs { group.addTask { await Self.probe(a) } }
            for await r in group {
                if let r {
                    group.cancelAll()
                    return r
                }
            }
            return nil
        }
        if let found { return .direct(found) }
        if let relay = pairing.relay { return .relay(relay) }
        return nil
    }

    nonisolated private static func probe(_ base: String) async -> String? {
        guard let url = URL(string: "\(base)/remote/ping") else { return nil }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              String(decoding: data, as: UTF8.self).contains("\"jarvis\":true") else { return nil }
        return base
    }

    private func stream(_ route: RemoteRoute) async throws {
        guard let url = URL(string: "\(route.base)/remote/\(pairing.deviceId)/events") else { throw RemoteError.notConnected }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(pairing.token)", forHTTPHeaderField: "Authorization")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, resp) = try await session.bytes(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw RemoteError.unauthorized }
        guard status == 200 else { throw RemoteError.http(status) }
        state = .connected(route)
        onConnected?()
        // One envelope per `data:` line (the Mac and the relay never split them).
        for try await line in bytes.lines {
            if line.hasPrefix("data: ") { receive(String(line.dropFirst(6))) }
        }
        throw RemoteError.server("The connection to your Mac closed.")
    }

    private func receive(_ envelope: String) {
        guard let data = try? Envelope.open(envelope, pairing: pairing),
              let head = try? JSONDecoder().decode(Inbound.self, from: data) else { return }
        if head.t == "res", let id = head.id, let cont = pending.removeValue(forKey: id) {
            if head.ok == true { cont.resume(returning: data) } else { cont.resume(throwing: RemoteError.server(head.error ?? "Failed")) }
        } else if head.t == "ev", let e = head.e {
            onEvent?(e, data)
        }
    }

    private func failAll(_ error: Error) {
        let all = pending
        pending = [:]
        for c in all.values { c.resume(throwing: error) }
    }

    // ---- requests ------------------------------------------------------------------------

    private struct Request<P: Encodable>: Encodable {
        var t = "req"
        var id: String
        var ts: Int64
        var method: String
        var params: P
    }

    func call<T: Decodable>(_ method: String, _ params: some Encodable = Empty(), timeout: Double = 30) async throws -> T {
        guard case .connected(let route) = state else { throw RemoteError.notConnected }
        let id = UUID().uuidString
        let body = try JSONEncoder().encode(Request(id: id, ts: Int64(Date().timeIntervalSince1970 * 1000), method: method, params: params))
        let envelope = try Envelope.seal(body, pairing: pairing)
        let raw: Data = try await withCheckedThrowingContinuation { cont in
            pending[id] = cont
            Task {
                do { try await post(route, envelope) } catch { pending.removeValue(forKey: id)?.resume(throwing: error) }
            }
            Task {
                try? await Task.sleep(for: .seconds(timeout))
                pending.removeValue(forKey: id)?.resume(throwing: RemoteError.timeout)
            }
        }
        return try JSONDecoder().decode(ResultBox<T>.self, from: raw).result
    }

    private func post(_ route: RemoteRoute, _ envelope: String) async throws {
        guard let url = URL(string: "\(route.base)/remote/\(pairing.deviceId)/send") else { throw RemoteError.notConnected }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 20
        req.setValue("Bearer \(pairing.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(["data": envelope])
        let (_, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw RemoteError.unauthorized }
        if status == 503 { throw RemoteError.macOffline }
        guard (200..<300).contains(status) else { throw RemoteError.http(status) }
    }
}
