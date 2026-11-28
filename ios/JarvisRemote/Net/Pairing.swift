import CryptoKit
import Foundation
import Security

/// Everything the phone knows about the Mac it's paired with. Comes from the QR code (jarvis://pair?…).
struct Pairing: Codable, Equatable, Sendable {
    var deviceId: String
    /// 32-byte AES key, base64url.
    var key: String
    var macName: String
    /// Direct URLs (LAN, .local, Tailscale), refreshed on every connect.
    var addresses: [String]
    /// The relay, for when the Mac isn't reachable directly.
    var relay: String?

    var symmetricKey: SymmetricKey { SymmetricKey(data: Data(base64URL: key) ?? Data()) }

    enum ParseError: LocalizedError {
        case notAPairingLink, missingField(String), badKey, newerProtocol
        var errorDescription: String? {
            switch self {
            case .notAPairingLink: "That isn't a Jarvis pairing code. On your Mac open Jarvis → Settings → Phone → Pair iPhone."
            case .missingField(let f): "The pairing code is incomplete (\(f) missing). Make a new one on your Mac."
            case .badKey: "The pairing code's key is damaged. Make a new one on your Mac."
            case .newerProtocol: "This pairing code is from a newer Jarvis. Update the app."
            }
        }
    }

    init(deviceId: String, key: String, macName: String, addresses: [String], relay: String?) {
        self.deviceId = deviceId
        self.key = key
        self.macName = macName
        self.addresses = addresses
        self.relay = relay
    }

    init(link raw: String) throws {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: s), comps.scheme == "jarvis", comps.host == "pair" else { throw ParseError.notAPairingLink }
        let q = Dictionary((comps.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        if let v = Int(q["v"] ?? "1"), v > 1 { throw ParseError.newerProtocol }
        guard let d = q["d"], !d.isEmpty else { throw ParseError.missingField("device") }
        guard let k = q["k"], let kd = Data(base64URL: k), kd.count == 32 else { throw ParseError.badKey }
        let addrs = (q["a"] ?? "").split(separator: ",").map(String.init).filter { $0.hasPrefix("http") }
        let relay = q["r"].flatMap { $0.hasPrefix("https://") || $0.hasPrefix("http://localhost") ? $0 : nil }
        guard !addrs.isEmpty || relay != nil else { throw ParseError.missingField("address") }
        self.init(deviceId: d, key: k, macName: q["n"].flatMap { $0.isEmpty ? nil : $0 } ?? "Mac", addresses: addrs, relay: relay)
    }

    /// What the Mac and the relay check before anything else (HMAC of the key, like deviceToken in crypto.ts).
    var token: String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data("jarvis-remote-token".utf8), using: symmetricKey)
        return Data(mac).base64URLEncodedString()
    }
}

extension Data {
    init?(base64URL s: String) {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        self.init(base64Encoded: b)
    }

    func base64URLEncodedString() -> String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

/// The pairing lives in the Keychain (this device only, never in backups).
enum PairingStore {
    private static let service = "de.damonbasler.jarvis.remote"
    private static let account = "pairing"

    static func load() -> Pairing? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: data)
    }

    static func save(_ p: Pairing) {
        guard let data = try? JSONEncoder().encode(p) else { return }
        clear()
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data
        ]
        SecItemAdd(q as CFDictionary, nil)
    }

    static func clear() {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        SecItemDelete(q as CFDictionary)
    }
}

/// AES-256-GCM, same layout as seal/open in src/main/remote/crypto.ts.
enum Envelope {
    static func seal(_ plaintext: Data, pairing: Pairing) throws -> String {
        let box = try AES.GCM.seal(plaintext, using: pairing.symmetricKey, authenticating: Data("\(pairing.deviceId):p2m".utf8))
        guard let combined = box.combined else { throw CryptoKitError.incorrectParameterSize }
        return combined.base64EncodedString()
    }

    static func open(_ envelope: String, pairing: Pairing) throws -> Data {
        guard let raw = Data(base64Encoded: envelope) else { throw CryptoKitError.incorrectParameterSize }
        let box = try AES.GCM.SealedBox(combined: raw)
        return try AES.GCM.open(box, using: pairing.symmetricKey, authenticating: Data("\(pairing.deviceId):m2p".utf8))
    }
}
