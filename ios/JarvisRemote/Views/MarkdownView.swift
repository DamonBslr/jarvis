import SwiftUI

/// Small block-level Markdown renderer for agent answers: paragraphs, headings, lists, quotes, code fences
/// and tables (shown as monospaced text). Inline styling comes from AttributedString.
struct MarkdownView: View {
    let text: String

    var body: some View {
        let blocks = Self.parse(text)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in
                view(for: b)
            }
        }
        .textSelection(.enabled)
    }

    enum Block {
        case paragraph(String)
        case heading(Int, String)
        case bullet([(marker: String, text: String, indent: Int)])
        case quote(String)
        case code(String, lang: String)
        case table(String)
        case rule
    }

    @ViewBuilder private func view(for b: Block) -> some View {
        switch b {
        case .paragraph(let s):
            Text(inline(s)).font(.body).foregroundStyle(Theme.text)
        case .heading(let level, let s):
            Text(inline(s))
                .font(level <= 1 ? .title3.weight(.semibold) : level == 2 ? .headline : .subheadline.weight(.semibold))
                .foregroundStyle(Theme.text)
                .padding(.top, 4)
        case .bullet(let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, it in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(it.marker).foregroundStyle(Theme.muted).monospacedDigit()
                        Text(inline(it.text)).foregroundStyle(Theme.text)
                    }
                    .padding(.leading, CGFloat(it.indent) * 14)
                }
            }
        case .quote(let s):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 1).fill(Theme.accent.opacity(0.5)).frame(width: 3)
                Text(inline(s)).foregroundStyle(Theme.text2)
            }
        case .code(let c, _):
            CodeBlock(code: c)
        case .table(let t):
            CodeBlock(code: t)
        case .rule:
            Divider().overlay(Theme.line)
        }
    }

    private func inline(_ s: String) -> AttributedString {
        var a = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        for run in a.runs where run.inlinePresentationIntent?.contains(.code) == true {
            a[run.range].font = .system(.callout, design: .monospaced)
            a[run.range].foregroundColor = Theme.accent
        }
        for run in a.runs where run.link != nil {
            a[run.range].foregroundColor = Theme.accent
        }
        return a
    }

    static func parse(_ text: String) -> [Block] {
        var blocks: [Block] = []
        var para: [String] = []
        var list: [(String, String, Int)] = []
        var lines = text.components(separatedBy: "\n")[...]

        func flushPara() {
            if !para.isEmpty { blocks.append(.paragraph(para.joined(separator: "\n"))) }
            para = []
        }
        func flushList() {
            if !list.isEmpty { blocks.append(.bullet(list.map { (marker: $0.0, text: $0.1, indent: $0.2) })) }
            list = []
        }

        while let line = lines.popFirst() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                flushPara(); flushList()
                let lang = String(trimmed.dropFirst(3))
                var code: [String] = []
                while let l = lines.popFirst(), !l.trimmingCharacters(in: .whitespaces).hasPrefix("```") { code.append(l) }
                blocks.append(.code(code.joined(separator: "\n"), lang: lang))
            } else if trimmed.isEmpty {
                flushPara(); flushList()
            } else if let m = trimmed.firstMatch(of: /^(#{1,6})\s+(.*)$/) {
                flushPara(); flushList()
                blocks.append(.heading(m.1.count, String(m.2)))
            } else if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                flushPara(); flushList()
                blocks.append(.rule)
            } else if trimmed.hasPrefix("|") {
                flushPara(); flushList()
                var rows = [trimmed]
                while let next = lines.first, next.trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    rows.append(next.trimmingCharacters(in: .whitespaces))
                    lines = lines.dropFirst()
                }
                blocks.append(.table(rows.filter { !$0.contains("---") }.joined(separator: "\n")))
            } else if trimmed.hasPrefix(">") {
                flushPara(); flushList()
                var quote = [String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)]
                while let next = lines.first, next.trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    quote.append(String(next.trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces))
                    lines = lines.dropFirst()
                }
                blocks.append(.quote(quote.joined(separator: "\n")))
            } else if let m = line.firstMatch(of: /^(\s*)([-*+]|\d+[.)])\s+(.*)$/) {
                flushPara()
                let indent = m.1.count / 2
                let marker = m.2 == "-" || m.2 == "*" || m.2 == "+" ? "•" : String(m.2)
                var item = String(m.3)
                if item.hasPrefix("[ ] ") { item = "☐ " + item.dropFirst(4) }
                if item.hasPrefix("[x] ") || item.hasPrefix("[X] ") { item = "☑ " + item.dropFirst(4) }
                list.append((marker, item, min(indent, 4)))
            } else if !list.isEmpty, line.hasPrefix("  ") {
                // continuation of a list item
                list[list.count - 1].1 += " " + trimmed
            } else {
                flushList()
                para.append(line)
            }
        }
        flushPara(); flushList()
        return blocks
    }
}

struct CodeBlock: View {
    let code: String
    var tint: Color? = nil

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code)
                .font(.system(.footnote, design: .monospaced))
                .foregroundStyle(tint ?? Theme.text2)
                .textSelection(.enabled)
                .padding(10)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.code, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.line))
    }
}
