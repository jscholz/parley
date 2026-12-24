import XCTest
@testable import ParleyCore

final class CaptureRouteTests: XCTestCase {
    func testRouteReasons() {
        let reasons: [(UInt, String, Bool)] = [
            (0, "unknown", false),
            (1, "newDeviceAvailable", true),
            (2, "oldDeviceUnavailable", true),
            (3, "categoryChange", false),
            (4, "override", false),
            (6, "wakeFromSleep", false),
            (7, "noSuitableRouteForCategory", false),
            (8, "routeConfigurationChange", false),
            (99, "future reason", false)
        ]
        for (raw, name, deviceEvent) in reasons {
            for changed in [false, true] {
                let reason = (rawValue: raw, inputChanged: changed)
                XCTAssertEqual(shouldRestartCapture(reason: reason, engineRunning: true, formatChanged: false),
                               deviceEvent && changed, name)
                XCTAssertTrue(shouldRestartCapture(reason: reason, engineRunning: false, formatChanged: false), name)
                XCTAssertTrue(shouldRestartCapture(reason: reason, engineRunning: true, formatChanged: true), name)
            }
        }
    }
}
