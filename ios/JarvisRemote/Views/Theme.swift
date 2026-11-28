import SwiftUI

/// The desktop app's palette (src/renderer/src/styles.css).
enum Theme {
    static let chrome = Color(hex: 0x0E1013)
    static let bg = Color(hex: 0x131519)
    static let panel = Color(hex: 0x191C21)
    static let raised = Color(hex: 0x20242A)
    static let code = Color(hex: 0x0D0F12)
    static let line = Color.white.opacity(0.085)
    static let text = Color(hex: 0xE8EAED)
    static let text2 = Color(hex: 0xC3C8CF)
    static let muted = Color(hex: 0xA1A8B3)
    static let faint = Color(hex: 0x8A919B)
    static let accent = Color(hex: 0x6CC8DA)
    static let accentSoft = Color(hex: 0x6CC8DA).opacity(0.12)
    static let accentFill = Color(hex: 0x2A8294)
    static let ok = Color(hex: 0x5FCF8F)
    static let warn = Color(hex: 0xE7B357)
    static let err = Color(hex: 0xEE8080)

    static func provider(_ p: Provider?) -> Color {
        switch p {
        case .claude: Color(hex: 0xDF9F7C)
        case .codex: Color(hex: 0xA1ACFF)
        case .ollama: Color(hex: 0x84D3A8)
        case nil: muted
        }
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}

/// "~/code/jarvis" → "jarvis".
func folderName(_ path: String) -> String {
    let last = (path as NSString).lastPathComponent
    return last.isEmpty ? path : last
}

func relativeTime(_ ms: Double) -> String {
    let d = Date(timeIntervalSince1970: ms / 1000)
    if Date().timeIntervalSince(d) < 60 { return "now" }
    let f = RelativeDateTimeFormatter()
    f.unitsStyle = .abbreviated
    return f.localizedString(for: d, relativeTo: Date())
}
