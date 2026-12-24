import SwiftUI

struct MenuPanel<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @Environment(\.displayScale) private var scale

    var body: some View {
        let outline = RoundedRectangle(cornerRadius: 14)
        VStack(spacing: 0) { content() }
            .font(.subheadline)
            .foregroundStyle(Theme.Colors.text)
            .buttonStyle(.plain)
            .tint(Theme.Colors.accent)
            .padding(6)
            .background(Theme.Colors.surface, in: outline)
            .overlay(outline.strokeBorder(Theme.Colors.separator, lineWidth: 1 / scale).allowsHitTesting(false))
    }
}

extension View {
    func menuPopover<Rows: View>(isPresented: Binding<Bool>, @ViewBuilder rows: @escaping () -> Rows) -> some View {
        popover(isPresented: isPresented) {
            PopoverPanel(rows: rows)
                .presentationBackground(Theme.Colors.surface)
                .presentationCompactAdaptation(.popover)
        }
    }
}

private struct PopoverPanel<Rows: View>: View {
    @ViewBuilder let rows: () -> Rows
    @State private var height: CGFloat = 100

    var body: some View {
        // Request the rows' natural height but accept less space above the keyboard.
        ScrollView {
            MenuPanel(content: rows)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(minWidth: 0, idealWidth: 340, maxWidth: 340, idealHeight: height, maxHeight: height)
    }
}

private struct RowIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol)
            .foregroundStyle(Theme.Colors.textSecondary)
            .frame(width: 20)
            .accessibilityHidden(true)
    }
}

struct MenuSwitchRow: View {
    let title: String
    let symbol: String
    @Binding var isOn: Bool

    var body: some View {
        Toggle(isOn: $isOn) {
            HStack(spacing: 12) {
                RowIcon(symbol: symbol)
                Text(title).fixedSize(horizontal: false, vertical: true)
            }
        }
        .toggleStyle(.switch)
        .padding(.horizontal, 10)
        .frame(minHeight: 44)
    }
}

struct MenuOption<Value: Hashable> {
    let value: Value
    let title: String
    var short: String? = nil
    var detail: String? = nil
}

struct MenuChoiceRow<Option: Hashable>: View {
    let title: String
    let symbol: String
    @Binding var selection: Option
    let options: [MenuOption<Option>]
    @State private var expanded: Bool
    @Environment(\.isEnabled) private var enabled

    init(title: String, symbol: String, selection: Binding<Option>, options: [MenuOption<Option>],
         initiallyExpanded: Bool = false) {
        self.title = title
        self.symbol = symbol
        _selection = selection
        self.options = options
        _expanded = State(initialValue: initiallyExpanded)
    }

    var body: some View {
        let current = options.first { $0.value == selection }
        let value = current?.short ?? current?.title ?? ""
        VStack(spacing: 8) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 12) {
                    RowIcon(symbol: symbol)
                    ViewThatFits(in: .horizontal) {
                        HStack {
                            Text(title).fixedSize()
                            Spacer(minLength: 0)
                            Text(value).font(.footnote).foregroundStyle(Theme.Colors.textSecondary).fixedSize()
                        }
                        VStack(alignment: .leading) {
                            Text(title)
                            Text(value).font(.footnote).foregroundStyle(Theme.Colors.textSecondary)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .background(expanded ? Theme.Colors.surfaceRaised : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
            }
            .accessibilityLabel(title)
            .accessibilityValue(value + (expanded ? ", expanded" : ", collapsed"))

            if expanded {
                MenuPanel {
                    ForEach(options, id: \.value) { option in
                        optionButton(option)
                    }
                }
            }
        }
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .opacity(enabled ? 1 : 0.5)
        .onChange(of: enabled) { _, active in
            if !active { expanded = false }
        }
    }

    private func optionButton(_ option: MenuOption<Option>) -> some View {
        let selected = selection == option.value
        return Button {
            expanded = false
            selection = option.value
        } label: {
            HStack(spacing: 4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.title)
                    if let detail = option.detail {
                        Text(detail).font(.caption).foregroundStyle(Theme.Colors.textSecondary)
                            .lineLimit(2).minimumScaleFactor(0.3)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "checkmark").foregroundStyle(Theme.Colors.accent)
                    .opacity(selected ? 1 : 0).accessibilityHidden(true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
