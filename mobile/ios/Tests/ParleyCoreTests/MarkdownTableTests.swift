import XCTest
@testable import ParleyCore

final class MarkdownTableTests: XCTestCase {
    // A 390 pt phone: the transcript cell has 20 pt margins, the table draws a 1 pt outer hairline, and each cell
    // has 11 pt padding either side plus its hairline. About nine characters of 17 pt text is 77 pt.
    private let available: CGFloat = 390 - 40 - 1
    private let padding: CGFloat = 23
    private let minReadable: CGFloat = 77
    private var content2: CGFloat { available - 2 * padding }

    private func plan(_ natural: [CGFloat], available: CGFloat? = nil) -> TableLayout.Plan {
        TableLayout.plan(natural: natural, available: available ?? self.available, padding: padding, minReadable: minReadable)
    }

    private func widths(_ plan: TableLayout.Plan, file: StaticString = #filePath, line: UInt = #line) -> [CGFloat] {
        guard case .grid(let widths) = plan else { XCTFail("expected columns, got \(plan)", file: file, line: line); return [] }
        return widths
    }

    /// The reported screenshot: short labels ("GAN + feature matching") beside long sentences.
    func testTwoColumnsOfLabelAndSentenceFitThePhoneAndWrap() {
        let w = widths(plan([190, 620]))
        XCTAssertEqual(w.count, 2)
        XCTAssertLessThanOrEqual(w.reduce(0, +), content2, "never wider than the screen")
        XCTAssertGreaterThanOrEqual(w.min()!, minReadable)
        XCTAssertLessThanOrEqual(w[0], content2 * TableLayout.shortShare + 10, "the label column is capped near 40%")
        XCTAssertGreaterThan(w[1], w[0], "the sentence column takes the rest")
        XCTAssertEqual(w, [128, 174])
    }

    func testAShortLabelColumnKeepsItsNaturalWidth() {
        let w = widths(plan([100, 620]))
        XCTAssertEqual(w[0], 100)
        XCTAssertEqual(w[1], content2 - 100)
    }

    func testThreeShortColumnsKeepTheirNaturalWidths() {
        XCTAssertEqual(plan([40, 60, 50]), .grid([40, 60, 50]))
    }

    func testThreeColumnsThatMustWrapShareTheWidth() {
        let content = available - 3 * padding
        let w = widths(plan([60, 300, 400]))
        XCTAssertEqual(w[0], 60)
        XCTAssertLessThanOrEqual(w.reduce(0, +), content)
        XCTAssertGreaterThanOrEqual(w[1], minReadable)
        XCTAssertGreaterThanOrEqual(w[2], minReadable)
    }

    func testSixColumnsThatDoNotFitAreStacked() {
        XCTAssertEqual(plan(Array(repeating: 80, count: 6)), .stacked)
    }

    func testSixTinyColumnsThatFitStayColumns() {
        XCTAssertEqual(plan(Array(repeating: 20, count: 6)), .grid(Array(repeating: 20, count: 6)))
    }

    func testTooNarrowForNineCharactersAColumnIsStacked() {
        // Two wrapping columns need 2 × 77 pt of text; 150 pt (very large text, or a narrow column) has 104.
        XCTAssertEqual(plan([190, 620], available: 150), .stacked)
    }

    func testAnUnbrokenURLCellWrapsInsideTheScreen() {
        let w = widths(plan([60, 2400]))
        XCTAssertEqual(w[0], 60)
        XCTAssertEqual(w[1], content2 - 60)
        XCTAssertTrue(w.allSatisfy(\.isFinite))
    }

    func testEmptyColumnsAndBadWidths() {
        XCTAssertEqual(plan([0, 10]), .grid([0, 10]))
        XCTAssertEqual(plan([]), .stacked)
        XCTAssertEqual(plan([10], available: 0), .stacked)
        XCTAssertEqual(plan([10], available: .infinity), .stacked)
    }

    func testEachRowIsAsTallAsItsTallestCell() {
        XCTAssertEqual(TableLayout.rowHeights([[20, 60, 41], [20, 20, 20], []], verticalPadding: 14), [74, 34, 14])
    }

    func testParsesHeaderAndRowsPaddingShortRowsAndCuttingLongOnes() {
        let table = MarkdownTable.parse("| Method | Goal |\n|---|:---:|\n| GAN | Recover the signal |\n| Short |\n| a | b | extra |")
        XCTAssertEqual(table?.header, ["Method", "Goal"])
        XCTAssertEqual(table?.rows, [["GAN", "Recover the signal"], ["Short", ""], ["a", "b"]])
    }

    func testParsesEmptyCellsEscapedPipesAndNoOuterPipes() {
        XCTAssertEqual(MarkdownTable.parse("a | |\n--- | ---\n| | x \\| y |")?.rows, [["", "x | y"]])
        XCTAssertEqual(MarkdownTable.parse("a | |\n--- | ---\n | x")?.header, ["a", ""])
        XCTAssertEqual(MarkdownTable.cells("| `a\\|b` | c |"), ["`a|b`", "c"])
    }

    func testAnImageLineIsNotATable() {
        XCTAssertNil(MarkdownTable.parse("![clip](https://example.com/a.mp4)"))
        XCTAssertNil(MarkdownTable.parse("a | b\nnot a separator"))
    }
}
