// Generated from design/tokens.json by scripts/gen-design-tokens.mjs. Do not edit.
import SwiftUI

enum Theme {
    enum Colors {
        /// page background
        static let bg = Color(light: 0xFAF9F6FF, dark: 0x1B1B1AFF)
        /// sidebar, sheets, cards
        static let surface = Color(light: 0xFFFFFFFF, dark: 0x242423FF)
        /// composer, user bubble, selected row, code
        static let surfaceRaised = Color(light: 0xEFEDE7FF, dark: 0x2F2F2DFF)
        /// the user's own messages: a soft wash of the accent
        static let userBubble = Color(light: 0xE3ECDDFF, dark: 0x2B3529FF)
        /// primary text
        static let text = Color(light: 0x1A1A18FF, dark: 0xECECEAFF)
        /// timestamps, tool rows, placeholders
        static let textSecondary = Color(light: 0x6A6862FF, dark: 0x9C9B96FF)
        /// the few hairlines that remain
        static let separator = Color(light: 0x00000014, dark: 0xFFFFFF14)
        /// send button, links, selection. Nothing else. The logo's sage green (#779B6F), tuned per mode for contrast: as text it holds 4.5:1 on bg, surface, surfaceRaised and userBubble.
        static let accent = Color(light: 0x4C7244FF, dark: 0x8DB582FF)
        /// icon or text on an accent fill
        static let onAccent = Color(light: 0xFFFFFFFF, dark: 0x10180EFF)
        /// errors, destructive actions, the live-recording mark. As text it holds 4.5:1 on every background above.
        static let danger = Color(light: 0xB3413AFF, dark: 0xE07E75FF)
        /// icon or text on a danger fill
        static let onDanger = Color(light: 0xFFFFFFFF, dark: 0x1A0A08FF)
        /// needs your decision or attention: approvals, unsent drafts, reconnecting, quota. A pause, not an error.
        static let warning = Color(light: 0x8A5A0BFF, dark: 0xD9A441FF)
        /// icon or text on a warning fill
        static let onWarning = Color(light: 0xFFFFFFFF, dark: 0x1A1305FF)
        /// finished and healthy: a run that passed, a recording that landed. Not the accent.
        static let success = Color(light: 0x2B7248FF, dark: 0x6FBF8AFF)
        /// selection wash and active chips: the accent at low strength
        static let accentSoft = Color(light: 0x4C72441A, dark: 0x8DB58224)
        /// focus ring and pulse around an accent control
        static let accentGlow = Color(light: 0x4C724433, dark: 0x8DB58240)
        /// outlines that must be seen: inputs, buttons, scrollbar thumbs
        static let borderStrong = Color(light: 0x00000033, dark: 0xFFFFFF2E)
        /// the quietest wash: code blocks, grouped rows
        static let fillSubtle = Color(light: 0x00000007, dark: 0xFFFFFF08)
        /// hover and pressed wash over any surface
        static let fill = Color(light: 0x0000000D, dark: 0xFFFFFF0D)
        /// dimming layer behind a modal
        static let scrim = Color(light: 0x0000008C, dark: 0x0000008C)
        /// usage chart, input tokens. The three chart hues are a categorical set checked per mode: 3:1 on bg and surface, colour-blind separation between neighbours in the stack.
        static let chartInput = Color(light: 0x3F7F3AFF, dark: 0x5A9E4BFF)
        /// usage chart, cache-read tokens
        static let chartCache = Color(light: 0x5B7FC0FF, dark: 0x6C8FD0FF)
        /// usage chart, output tokens
        static let chartOutput = Color(light: 0xC2620FFF, dark: 0xCF6F2EFF)
        /// drop shadow under a floating card or tooltip
        static let shadow = Color(light: 0x00000040, dark: 0x00000040)
    }
    enum Fonts {
        /// 13 pt at the default text size
        static let caption = Font.footnote
        /// 15 pt at the default text size
        static let small = Font.subheadline
        /// 17 pt at the default text size
        static let body = Font.body
        /// 20 pt at the default text size
        static let title = Font.title3
        /// 28 pt at the default text size
        static let display = Font.title
    }
    enum Space {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 24
    }
    enum Radius {
        static let control: CGFloat = 12
        static let bubble: CGFloat = 22
        static let composer: CGFloat = 26
    }
}
