import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// The transcript's scrolling list. UIKit rather than a SwiftUI lazy stack because a chat needs three things a lazy
/// stack only approximates: open exactly at the bottom, keep the reader's place when an older page arrives above,
/// and follow the bottom while a reply grows. Rows are still SwiftUI, hosted in the cells.
struct TranscriptList: UIViewRepresentable {
    let items: [TranscriptItem]
    let hasMore: Bool
    /// Height of whatever floats over the bottom of the list (the composer), so the last row can scroll clear of it.
    var bottomInset: CGFloat = 0
    let actions: TranscriptActions
    /// Set to a row's id to scroll it into view (a pinned message picked from the list); cleared once done.
    var jumpTo: Binding<Int?> = .constant(nil)
    /// The rows are a window with newer messages not loaded: reaching the bottom asks for more instead of pinning.
    var hasNewer = false
    var onReachBottom: () -> Void = {}
    /// Whether the list is following the newest rows (at the bottom), for the chat screen to read.
    var following: Binding<Bool> = .constant(true)
    /// Set to true to scroll to the bottom and follow again; reset by the list.
    var returnToBottom: Binding<Bool> = .constant(false)
    /// The jump-to-latest button's state, for the chat screen to draw.
    var jump: Binding<TranscriptScroll.Jump> = .constant(.init())
    let onReachTop: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UICollectionView {
        var config = UICollectionLayoutListConfiguration(appearance: .plain)
        config.showsSeparators = false
        config.backgroundColor = .clear
        let view = ResizeAwareCollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: config))
        view.backgroundColor = UIColor(Theme.Colors.bg)
        view.keyboardDismissMode = .interactive
        view.alwaysBounceVertical = true
        view.allowsSelection = false
        view.delegate = context.coordinator
        context.coordinator.actions = actions
        context.coordinator.attach(view)
        view.onResize = { [weak coordinator = context.coordinator] in coordinator?.visibleAreaChanged() }
        view.onSettle = { [weak coordinator = context.coordinator] in coordinator?.settleAfterHold() }
        return view
    }

    func updateUIView(_ view: UICollectionView, context: Context) {
        context.coordinator.onReachTop = onReachTop
        context.coordinator.actions = actions
        context.coordinator.hasMore = hasMore
        context.coordinator.hasNewer = hasNewer
        context.coordinator.onReachBottom = onReachBottom
        context.coordinator.following = following
        context.coordinator.jump = jump
        if view.contentInset.bottom != bottomInset {
            view.contentInset.bottom = bottomInset
            view.verticalScrollIndicatorInsets.bottom = bottomInset
        }
        context.coordinator.apply(items)
        if let target = jumpTo.wrappedValue {
            context.coordinator.scroll(toItem: target)
            DispatchQueue.main.async { jumpTo.wrappedValue = nil }
        }
        if returnToBottom.wrappedValue {
            context.coordinator.followAgain()
            DispatchQueue.main.async { returnToBottom.wrappedValue = false }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UICollectionViewDelegate {
        var onReachTop: () -> Void = {}
        var actions: TranscriptActions?
        var hasMore = false
        var hasNewer = false { didSet { if hasNewer { pinned = false } else if oldValue { askedForNewer = false } } }
        var onReachBottom: () -> Void = {}
        private var askedForNewer = false
        private weak var view: UICollectionView?
        private var dataSource: UICollectionViewDiffableDataSource<Int, Int>?
        private var items: [TranscriptItem] = []
        private var byID: [Int: TranscriptItem] = [:]
        private var askedForOlder = false
        /// The reader is at the newest row and wants to stay there. Only their own scrolling changes it, so a
        /// growing reply, a new row or the keyboard never knocks the view off the bottom.
        private var pinned = true { didSet { if pinned { unseen.removeAll() } } }
        /// Replies that arrived while the reader was scrolled up (the button's badge); cleared once following again.
        private var unseen = Set<Int>()
        private var jumpState = TranscriptScroll.Jump()
        var jump: Binding<TranscriptScroll.Jump>?
        private var sizeObservation: NSKeyValueObservation?
        /// How close to the bottom still counts as "reading the newest row".
        private let followSlack: CGFloat = 60

        func attach(_ view: UICollectionView) {
            self.view = view
            observingBackground = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak view] _ in
                MainActor.assumeIsolated { (view as? ResizeAwareCollectionView)?.endHold() }
            }
            // Rows are measured as they appear and can grow afterwards (a streaming reply, a picture arriving):
            // whenever the content's height changes while the reader is on the newest row, stay there.
            sizeObservation = view.observe(\.contentSize, options: [.old, .new]) { [weak self] view, change in
                guard change.oldValue?.height != change.newValue?.height else { return }
                MainActor.assumeIsolated {
                    guard let self else { return }
                    defer { self.updateJump(view) }
                    guard self.pinned, !view.isDragging, !view.isDecelerating, !self.holdingStill else { return }
                    self.scrollToBottom(view)
                }
            }
            let cell = UICollectionView.CellRegistration<UICollectionViewListCell, Int> { [weak self] cell, _, id in
                guard let self, let item = self.byID[id], let actions = self.actions else { return }
                cell.contentConfiguration = UIHostingConfiguration { TranscriptItemView(item: item).environment(actions) }
                    .margins(.horizontal, 20)
                    .margins(.vertical, 12)
                cell.backgroundConfiguration = .clear()
            }
            dataSource = UICollectionViewDiffableDataSource<Int, Int>(collectionView: view) { view, indexPath, id in
                view.dequeueConfiguredReusableCell(using: cell, for: indexPath, item: id)
            }
        }

        func apply(_ incoming: [TranscriptItem]) {
            // The list refuses duplicate identifiers by crashing; whatever the data, never hand it any.
            var seen = Set<Int>()
            let new = incoming.filter { seen.insert($0.id).inserted }
            guard let view, let dataSource, new != items else { return }
            let old = items
            let wasEmpty = old.isEmpty
            let wasAtBottom = pinned && !hasNewer
            askedForNewer = false
            let anchor = wasEmpty || wasAtBottom ? nil : topAnchor(view)
            let changed = new.filter { item in byID[item.id].map { $0 != item } ?? false }.map(\.id)
            if !wasAtBottom { unseen.formUnion(TranscriptScroll.arrivals(from: old, to: new)) }

            items = new
            byID = Dictionary(new.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            askedForOlder = false

            var snapshot = NSDiffableDataSourceSnapshot<Int, Int>()
            snapshot.appendSections([0])
            snapshot.appendItems(new.map(\.id))
            snapshot.reconfigureItems(changed)
            dataSource.apply(snapshot, animatingDifferences: false)
            view.layoutIfNeeded()

            if wasEmpty {
                view.scrollToItem(at: IndexPath(item: new.count - 1, section: 0), at: .bottom, animated: false)
                view.layoutIfNeeded()
            }
            if wasEmpty || (wasAtBottom && !holdingStill) {
                scrollToBottom(view)
                // Cells are measured as they come on screen; one more pass lands on the true bottom.
                DispatchQueue.main.async { [weak self, weak view] in
                    guard let self, let view, !self.holdingStill else { return }
                    view.layoutIfNeeded()
                    self.scrollToBottom(view)
                }
            } else if let anchor {
                restore(anchor, in: view)
            }
            updateJump(view)
        }

        /// Bring one row to the middle of the screen and stop following the bottom.
        func scroll(toItem id: Int) {
            guard let view, let indexPath = dataSource?.indexPath(for: id) else { return }
            pinned = false
            view.scrollToItem(at: indexPath, at: .centeredVertically, animated: true)
        }

        // MARK: Position

        /// A finger is selecting a message's text: nothing may move the content under it.
        private var holdingStill: Bool { (view as? ResizeAwareCollectionView)?.holdingStill ?? false }

        private var observingBackground: NSObjectProtocol?

        deinit { if let observingBackground { NotificationCenter.default.removeObserver(observingBackground) } }

        /// A selection hold ended: settle what was put off (the keyboard went, the reply grew) toward the bottom if
        /// following, without moving the selected text out of sight; the rest follows once the selection goes.
        func settleAfterHold() {
            guard pinned, let view, !holdingStill else { return }
            let bottom = bottomOffset(view)
            var keep: ClosedRange<CGFloat>?
            if let text = (view as? ResizeAwareCollectionView)?.selecting, text.window != nil, let range = text.selectedTextRange, !range.isEmpty {
                let rects = text.selectionRects(for: range).map(\.rect).filter { !$0.isNull && !$0.isInfinite && $0.height > 0 }
                if let first = rects.first {
                    let span = text.convert(rects.dropFirst().reduce(first) { $0.union($1) }, to: view)
                    keep = span.minY...span.maxY
                }
            }
            let inset = view.adjustedContentInset
            let target = TranscriptScroll.settleOffset(offset: view.contentOffset.y, bottom: bottom, viewport: view.bounds.height,
                                                       insetTop: inset.top, insetBottom: inset.bottom, keep: keep)
            guard abs(view.contentOffset.y - target) > 0.5 else { return }
            UIView.animate(withDuration: 0.25) { view.contentOffset.y = target }
        }

        private func bottomOffset(_ view: UICollectionView) -> CGFloat {
            TranscriptScroll.bottomOffset(contentHeight: view.contentSize.height, viewport: view.bounds.height,
                                          insetTop: view.adjustedContentInset.top, insetBottom: view.adjustedContentInset.bottom)
        }

        private func isAtBottom(_ view: UICollectionView) -> Bool {
            let visibleBottom = view.contentOffset.y + view.bounds.height - view.adjustedContentInset.bottom
            return visibleBottom >= view.contentSize.height - followSlack
        }

        var following: Binding<Bool>?

        /// Back to the newest rows, and keep following them. From far up, jump to a screen above the bottom first, so
        /// only the last screenful scrolls.
        func followAgain() {
            guard let view else { return }
            pinned = true
            following?.wrappedValue = true
            view.setContentOffset(view.contentOffset, animated: false)   // stops a fling in progress
            let start = TranscriptScroll.jumpStart(offset: view.contentOffset.y, bottom: bottomOffset(view), viewport: view.bounds.height)
            if start > view.contentOffset.y + 0.5 { view.contentOffset.y = start }
            UIView.animate(withDuration: 0.25) { self.scrollToBottom(view) }
            updateJump(view)
        }

        /// Show the jump-to-latest button when the reader is more than the threshold above the bottom.
        private func updateJump(_ view: UICollectionView) {
            var state = TranscriptScroll.Jump(shown: TranscriptScroll.showsJump(offset: view.contentOffset.y, bottom: bottomOffset(view), hasNewer: hasNewer),
                                              unseen: unseen.count)
            if pinned { state.shown = false }
            guard state != jumpState else { return }
            jumpState = state
            // Off the update pass: this can run inside SwiftUI's update of the list.
            let binding = jump
            DispatchQueue.main.async { if binding?.wrappedValue != state { binding?.wrappedValue = state } }
        }

        private func scrollToBottom(_ view: UICollectionView) {
            guard !items.isEmpty else { return }
            let target = bottomOffset(view)
            if abs(view.contentOffset.y - target) > 0.5 { view.contentOffset.y = target }
        }

        /// The first row on screen and how far its top is from the top of the viewport.
        private func topAnchor(_ view: UICollectionView) -> (id: Int, offset: CGFloat)? {
            guard let indexPath = view.indexPathsForVisibleItems.min(),
                  let id = dataSource?.itemIdentifier(for: indexPath),
                  let frame = view.layoutAttributesForItem(at: indexPath)?.frame else { return nil }
            return (id, frame.minY - view.contentOffset.y)
        }

        private func restore(_ anchor: (id: Int, offset: CGFloat), in view: UICollectionView) {
            guard let indexPath = dataSource?.indexPath(for: anchor.id),
                  let frame = view.layoutAttributesForItem(at: indexPath)?.frame else { return }
            view.contentOffset.y = frame.minY - anchor.offset
        }

        // MARK: Paging

        func scrollViewDidChangeAdjustedContentInset(_ scrollView: UIScrollView) { visibleAreaChanged() }

        /// The keyboard or the composer changed how much of the list shows: stay on the newest row if we were there.
        func visibleAreaChanged() {
            guard pinned, let view, !holdingStill else { return }
            StallWatch.shared.mark("list resized (keyboard or composer)")
            scrollToBottom(view)
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            if scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating, let view, !holdingStill {
                pinned = !hasNewer && isAtBottom(view)
                if following?.wrappedValue != pinned { following?.wrappedValue = pinned }
            }
            if let view { updateJump(view) }
            if hasNewer, !askedForNewer, !items.isEmpty,
               scrollView.contentOffset.y + scrollView.bounds.height > scrollView.contentSize.height - 700 {
                askedForNewer = true
                onReachBottom()
            }
            guard hasMore, !askedForOlder, !items.isEmpty else { return }
            if scrollView.contentOffset.y + scrollView.adjustedContentInset.top < 800 {
                askedForOlder = true
                onReachTop()
            }
        }
    }
}

/// Reports when its size changes (the keyboard appearing shrinks it), and holds the content still while a finger
/// is selecting a message's text.
final class ResizeAwareCollectionView: UICollectionView {
    var onResize: (() -> Void)?
    /// A hold has ended (the finger lifted, the touch was cancelled, the selection went, the app left): apply what
    /// was put off. Called for every hold, so nothing put off is lost.
    var onSettle: (() -> Void)?
    private var lastSize: CGSize = .zero
    private var touchDown = false
    private var heldDuringTouch = false
    /// The message text view holding the selection, if any.
    private(set) weak var selecting: UITextView?

    /// A finger is down and a message's text has the selection: the list must not move (no follow-the-bottom
    /// scroll for the keyboard going, a growing reply or a new row) until the finger lifts.
    var holdingStill: Bool {
        // Not `isFirstResponder`: the keyboard starts going while the text view is still becoming first responder.
        // Scrolling the list by hand is not a hold: the reader moves it.
        guard touchDown, !isDragging, !isDecelerating, let selecting else { return false }
        return selecting.window != nil
    }

    override init(frame: CGRect, collectionViewLayout layout: UICollectionViewLayout) {
        super.init(frame: frame, collectionViewLayout: layout)
        let touches = TouchWatcher { [weak self] down in self?.touchChanged(down) }
        addGestureRecognizer(touches)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != lastSize {
            lastSize = bounds.size
            onResize?()
        }
    }

    func selectionStarted(_ text: UITextView) {
        selecting = text
        if touchDown { heldDuringTouch = true }
    }

    func selectionEnded(_ text: UITextView) {
        guard selecting === text else { return }
        selecting = nil
        if !touchDown { onSettle?() }
    }

    /// The app is leaving the foreground: end any hold now rather than wait for a touch that may never end.
    func endHold() {
        touchDown = false
        heldDuringTouch = false
        onSettle?()
    }

    private func touchChanged(_ down: Bool) {
        touchDown = down
        if down {
            heldDuringTouch = selecting != nil
        } else if heldDuringTouch {
            heldDuringTouch = false
            onSettle?()
        }
    }
}

/// Sees every touch on the list and its rows (including those its text views' own gestures take) without taking
/// part: it never recognizes, never delays or cancels a touch, and nothing waits for it.
private final class TouchWatcher: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private let onChange: (Bool) -> Void
    private var down = 0

    init(onChange: @escaping (Bool) -> Void) {
        self.onChange = onChange
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        if down == 0 { onChange(true) }
        down += touches.count
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }

    private func lift(_ touches: Set<UITouch>) {
        down -= touches.count
        if down <= 0 { state = .failed }
    }

    /// After the last touch ends, and when the system drops the gesture (an alert, the app leaving).
    override func reset() {
        super.reset()
        down = 0
        onChange(false)
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
