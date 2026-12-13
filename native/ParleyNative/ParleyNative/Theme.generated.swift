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
        /// send button, links, selection. Nothing else. The logo's sage green (#779B6F), tuned per mode for contrast.
        static let accent = Color(light: 0x557F4CFF, dark: 0x8DB582FF)
        /// icon or text on an accent fill
        static let onAccent = Color(light: 0xFFFFFFFF, dark: 0x10180EFF)
        /// errors, destructive actions
        static let danger = Color(light: 0xB3413AFF, dark: 0xD9695FFF)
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
    }
}
