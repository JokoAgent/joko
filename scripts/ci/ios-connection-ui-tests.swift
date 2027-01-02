import CoreGraphics
import CryptoKit
import Foundation
import Vision
import XCTest

// Real accessibility interactions with the shipped connection WebView. No
// injected JavaScript, mocked controls, external node or account is involved.
final class JokoConnectionUITests: XCTestCase {
    private var app: XCUIApplication!
    private var ownedLaunchArguments: [String] = []
    private var sdkRuntime = "relay"

    override func setUpWithError() throws {
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        let selected = environment["JOKO_CI_SDK_RUNTIME"] ?? "relay"
        guard ["relay", "iroh-native", "http-connect-native"].contains(selected) else {
            throw NSError(domain: "JokoCI", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unknown selected Mobile runtime."])
        }
        sdkRuntime = selected
        guard let metro = environment["JOKO_CI_METRO_LOCATION"], (metro.hasPrefix("127.0.0.1:") || metro.hasPrefix("[::1]:")),
              URL(string: "http://\(metro)")?.port != nil,
              let probe = environment["JOKO_CI_PROBE_PORT"], Int(probe) != nil else {
            throw NSError(domain: "JokoCI", code: 1, userInfo: [NSLocalizedDescriptionKey: "Owned local servers were not passed to the UI runner."])
        }
        app = XCUIApplication(bundleIdentifier: "app.joko.mobile")
        let launchArguments = ["-RCT_jsLocation", metro, "-RCT_packager_scheme", "http", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        ownedLaunchArguments = launchArguments
        // The runner owns each launch and checks the exact PID before and
        // after each test. XCTest must never start a replacement process.
        app.launchArguments = launchArguments
        let priorState = app.state
        let running = priorState == .runningForeground || priorState == .runningBackground || priorState == .runningBackgroundSuspended
        guard running else {
            XCTFail("The verified reopened application must still be running before activation. State: \(priorState.rawValue).")
            return
        }
        // Reuse the verified foreground occurrence without another synchronous
        // activation handoff. Background occurrences still need activation.
        if priorState != .runningForeground { app.activate() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        let nearbyExists = tab("Nearby").waitForExistence(timeout: 45)
        if !nearbyExists { try? recordPreInputSetupFailure(launchArguments: launchArguments) }
        XCTAssertTrue(nearbyExists)
        XCTAssertTrue(connectionPage.exists, "The real connection page must be present.")
        for label in ["Nearby", "Saved nodes", "Add Joko node"] {
            XCTAssertEqual(tabQuery(label).count, 1,
                           "The real connection page must own one exact \(label) control.")
        }
    }

    private func recordPreInputSetupFailure(launchArguments: [String], stage: String = "pre-input-setup") throws {
        // Every call site precedes any address or pairing input. Never attach a
        // later UI tree, including after a validation or transport operation.
        // A missing application cannot supply a screenshot or a hierarchy.
        // Preserve the original assertion instead of masking it with an AX error.
        guard app.state == .runningForeground, app.exists else { return }
        let prefix = stage == "pre-input-address" ? "00-address-pre-input" : "00-setup-pre-input"
        screenshot("\(prefix)-screen", reportProgress: false)
        let hierarchy = Data(app.debugDescription.utf8)
        let boundedHierarchy = Data(hierarchy.prefix(128 * 1024))
        let labels = ["Nearby", "Saved nodes", "Add Joko node"]
        var controls: [String: [String: Int]] = [:]
        for label in labels {
            let switches = tabQuery(label)
            controls[label] = ["buttons": app.buttons.matching(identifier: label).count,
                               "switches": switches.count,
                               "enabledSwitches": switches.matching(NSPredicate(format: "enabled == true")).count,
                               "selectedSwitches": switches.matching(NSPredicate(format: "value == %@", "1")).count]
        }
        controls["Nearby"]?["staticTexts"] = app.staticTexts.matching(identifier: "Nearby").count
        controls["Nearby"]?["allRoles"] = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Nearby")).count
        let state: [String: Any] = [
            "stage": stage, "connectionInputNotStarted": true,
            "configuredBundleIdentifier": "app.joko.mobile",
            "configuredLaunchArgumentsMatchOwnedServers": app.launchArguments == launchArguments,
            "ownedMetroPortReceived": true, "ownedProbePortReceived": true,
            "applicationState": app.state.rawValue, "webViewCount": app.webViews.count,
            "expectedControls": controls,
            "hierarchyBytes": boundedHierarchy.count, "hierarchyTruncated": hierarchy.count > boundedHierarchy.count
        ]
        let controlState = XCTAttachment(data: try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), uniformTypeIdentifier: "public.json")
        controlState.name = "\(prefix)-state"
        controlState.lifetime = .keepAlways
        add(controlState)
        let tree = XCTAttachment(data: boundedHierarchy, uniformTypeIdentifier: "public.plain-text")
        tree.name = "\(prefix)-hierarchy"
        tree.lifetime = .keepAlways
        add(tree)
    }

    private func screenshot(_ name: String, reportProgress: Bool = true, capture: XCUIScreenshot? = nil) {
        let attachment = XCTAttachment(screenshot: capture ?? app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if reportProgress { reportCheckpoint(name) }
    }

    private func reportCheckpoint(_ name: String) {
        if let probe = ProcessInfo.processInfo.environment["JOKO_CI_PROBE_PORT"],
           let url = URL(string: "http://127.0.0.1:\(probe)/ci-probe-progress/\(name)") {
            // xcodebuild may buffer its test output until completion. Report
            // only fixed checkpoint names to the owned loopback observer.
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = 2
            URLSession.shared.dataTask(with: request).resume()
        }
    }

    private func wait(_ element: XCUIElement, _ predicate: String, timeout: TimeInterval = 10,
                      file: StaticString = #filePath, line: UInt = #line) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: predicate), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: timeout), .completed,
                       "Connection control at line \(line) did not satisfy: \(predicate)", file: file, line: line)
    }

    // Both WebKit and native views can publish text before it has a usable activation
    // point. Asking XCTest for hittability during that interval fails the test
    // immediately, even when the next layout exposes the real glyph bounds.
    private func waitForStableLayout(_ element: XCUIElement, in window: XCUIElement? = nil,
                                     requireButton: Bool = false, timeout: TimeInterval = 10,
                                     file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        let viewport = window ?? app.windows.firstMatch
        var previous: CGRect?
        repeat {
            let frame = element.exists ? element.frame : .null
            if !frame.isEmpty && !frame.isInfinite && viewport.frame.contains(frame)
                && (!requireButton || (element.isEnabled && element.isHittable)) {
                if previous == frame { return }
                previous = frame
            } else {
                previous = nil
            }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
        let frame = try? element.snapshot().frame
        let bounds = try? viewport.snapshot().frame
        XCTFail("The original element never acquired stable on-screen bounds. element=\(String(describing: frame)), window=\(String(describing: bounds)).", file: file, line: line)
    }

    // The first Home button may already exist beneath the departing pairing
    // sheet. Only send one tap, on a stable, fully exposed native control.
    private func tapPresentedButton(_ button: XCUIElement, in window: XCUIElement? = nil,
                                    file: StaticString = #filePath, line: UInt = #line) {
        wait(button, "exists == true AND enabled == true AND hittable == true", timeout: 15, file: file, line: line)
        waitForStableLayout(button, in: window, requireButton: true, file: file, line: line)
        button.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private var connectionPage: XCUIElement { app.webViews.firstMatch }
    private func button(_ label: String) -> XCUIElement { connectionPage.buttons[label].firstMatch }
    // The shipped WKWebView exposes the segmented tabs as accessibility switches.
    // Keep the exact role/label query inside this application's connection page.
    private func tabQuery(_ label: String) -> XCUIElementQuery {
        connectionPage.switches.matching(NSPredicate(format: "label == %@", label))
    }
    private func tab(_ label: String) -> XCUIElement { tabQuery(label).firstMatch }

    private func dismissDevelopmentNotice(overlapping target: CGRect, beforeConnectionInput: Bool) {
        // A LogBox notice at the bottom can coexist with connection controls.
        // Dismiss only a known development notice covering this tap target.
        for prefix in ["Open debugger to view warnings.", "[expo-notifications] Error reading persisted"] {
            // This native LogBox version exposes the combined icon and message
            // as Other, with the exact observed "!, " label prefix.
            let notice = app.descendants(matching: .any).matching(NSPredicate(
                format: "label BEGINSWITH %@ OR label BEGINSWITH %@", prefix, "!, \(prefix)")).firstMatch
            let coversTarget = { notice.exists && notice.frame.intersects(target) }
            guard coversTarget(), notice.isHittable else { continue }
            let window = app.windows.firstMatch
            let closeNotice = {
                let frame = window.frame
                let noticeFrame = notice.frame
                // The LogBox close button has 12 points of trailing padding
                // and a 20-point width inside the measured notice.
                let closeCenter = CGPoint(x: noticeFrame.maxX - 22, y: noticeFrame.midY)
                XCTAssertGreaterThan(noticeFrame.width, 44)
                XCTAssertTrue(frame.contains(closeCenter))
                window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                    dx: closeCenter.x - frame.minX, dy: closeCenter.y - frame.minY)).tap()
            }
            closeNotice()
            let deadline = Date().addingTimeInterval(5)
            let unblocked = NSPredicate { _, _ in !coversTarget() }
            let first = XCTNSPredicateExpectation(predicate: unblocked, object: nil)
            if XCTWaiter.wait(for: [first], timeout: 1) != .completed,
               Date() < deadline, coversTarget(), notice.isHittable {
                closeNotice()
                let remaining = deadline.timeIntervalSinceNow
                if remaining > 0 {
                    let retry = XCTNSPredicateExpectation(predicate: unblocked, object: nil)
                    _ = XCTWaiter.wait(for: [retry], timeout: remaining)
                }
            }
            let stillBlocked = coversTarget()
            if stillBlocked && beforeConnectionInput {
                try? recordPreInputSetupFailure(launchArguments: ownedLaunchArguments)
            }
            XCTAssertFalse(stillBlocked, "The development notice still overlaps the intended control.")
        }
    }

    private func tap(_ element: XCUIElement, atCenter: Bool = false, beforeConnectionInput: Bool = false) {
        XCTAssertTrue(element.waitForExistence(timeout: 10))
        let initialFrame = element.frame
        dismissDevelopmentNotice(overlapping: initialFrame, beforeConnectionInput: beforeConnectionInput)
        // WKWebView's page can scroll while the native keyboard is open. Scroll
        // the actual page to expose the control rather than tapping coordinates.
        if !element.isHittable {
            var hittable = false
            for _ in 0..<4 where !hittable {
                connectionPage.swipeUp()
                hittable = element.isHittable
            }
            for _ in 0..<5 where !hittable {
                connectionPage.swipeDown()
                hittable = element.isHittable
            }
            let scrolledFrame = element.frame
            if scrolledFrame != initialFrame {
                dismissDevelopmentNotice(overlapping: scrolledFrame, beforeConnectionInput: beforeConnectionInput)
            }
            XCTAssertTrue(element.isHittable)
        }
        if atCenter {
            // Web controls can expose a native hit point outside the editable
            // area. Use the measured center of the exact labeled element.
            element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        } else {
            element.tap()
        }
    }

    @discardableResult
    private func dismissQuickPathIfPresent(until deadline: Date, checkSystemScreen: Bool = false) -> Bool {
        let guideText = "Speed up your typing by sliding your finger across the letters to compose a word."
        let guide = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", guideText)).firstMatch
        let dismissed: Bool
        let source: String
        if guide.exists {
            let proceed = app.buttons.matching(NSPredicate(format: "label == %@", "Continue")).firstMatch
            let window = app.windows.firstMatch
            let windowFrame = window.frame
            // XCTest can retire the system button during interruption handling.
            // Use its measured hit point from the app window while the guide is present.
            if proceed.waitForExistence(timeout: max(0, deadline.timeIntervalSinceNow)),
               let frame = try? proceed.snapshot().frame, !frame.isEmpty, windowFrame.contains(frame), guide.exists {
                window.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: frame.midX - windowFrame.minX, dy: frame.midY - windowFrame.minY)).tap()
            }
            let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: guide)
            dismissed = !guide.exists || XCTWaiter.wait(for: [gone], timeout: max(0, deadline.timeIntervalSinceNow)) == .completed
            source = "application-accessibility"
        } else {
            // The fresh Simulator can show QuickPath outside the application's
            // accessibility tree. Use the screen only for the first public address.
            guard checkSystemScreen, deadline.timeIntervalSinceNow > 0,
                  let observed = quickPathOnScreen(guideText), observed.guideVisible else { return false }
            guard let proceed = observed.continueButton, deadline.timeIntervalSinceNow > 0 else {
                XCTFail("The exact QuickPath guide must expose one visible Continue button below its text.")
                return false
            }
            app.coordinate(withNormalizedOffset: CGVector(dx: proceed.midX, dy: 1 - proceed.midY)).tap()
            var guideDisappeared = false
            while deadline.timeIntervalSinceNow > 0 {
                if let current = quickPathOnScreen(guideText), !current.guideVisible {
                    guideDisappeared = true
                    break
                }
                Thread.sleep(forTimeInterval: min(0.2, max(0, deadline.timeIntervalSinceNow)))
            }
            dismissed = guideDisappeared
            source = "system-screen"
        }
        if dismissed { reportCheckpoint("04-address-quickpath-dismissed") }
        let receipt: [String: Any] = ["scope": "owned-native-quickpath-guide-only",
            "guideText": guideText, "button": "Continue", "dismissed": dismissed, "source": source]
        if let data = try? JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys]) {
            let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
            attachment.name = "native-quickpath-guide-handled"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        XCTAssertTrue(dismissed, "The exact QuickPath guide must disappear after Continue.")
        return dismissed
    }

    private func quickPathOnScreen(_ guideText: String) -> (guideVisible: Bool, continueButton: CGRect?)? {
        guard let screenshot = XCUIScreen.main.screenshot().image.cgImage else { return nil }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        do { try VNImageRequestHandler(cgImage: screenshot).perform([request]) }
        catch { return nil }
        let lines = (request.results ?? []).compactMap { observation -> (text: String, bounds: CGRect)? in
            let bounds = observation.boundingBox
            guard bounds.midY < 0.4, let candidate = observation.topCandidates(1).first else { return nil }
            return (candidate.string.split(whereSeparator: \.isWhitespace).joined(separator: " "), bounds)
        }.sorted { $0.bounds.midY > $1.bounds.midY }
        let guideWords = guideText.split(separator: " ")
        for index in lines.indices {
            var words: [Substring] = []
            for line in lines[index...] {
                words.append(contentsOf: line.text.split(separator: " "))
                guard guideWords.starts(with: words) else { break }
                if words == guideWords {
                    let buttons = lines.filter { $0.text == "Continue" && $0.bounds.maxY < line.bounds.minY }
                    return (true, buttons.count == 1 ? buttons[0].bounds : nil)
                }
            }
        }
        return (false, nil)
    }

    private func recordPublicInputMismatch(_ field: XCUIElement, expected text: String, knownPublicInvitation: Bool,
                                           stage: String) {
        let probe = ProcessInfo.processInfo.environment["JOKO_CI_PROBE_PORT"] ?? ""
        let publicAddress = field.label == "Joko node address" && (text == "not-an-address"
            || (!probe.isEmpty && text == "http://127.0.0.1:\(probe)"))
        guard knownPublicInvitation || publicAddress else { return }
        // Only the owned public addresses and fixed .example invitation may
        // produce a bounded field receipt. Never attach a later UI tree.
        let observed = field.value
        let value = observed as? String
        let observedCharacters: Any = value.map { $0.count as Any } ?? NSNull()
        let observedText: Any = value.map { String($0.prefix(1024)) as Any } ?? NSNull()
        let diagnostic: [String: Any] = [
            "scope": knownPublicInvitation ? "fixed-public-connect-invitation-only" : "fixed-public-connection-address-only",
            "stage": stage,
            "hasFocus": field.hasFocus,
            "keyboardPresent": app.keyboards.firstMatch.exists,
            "valueType": observed.map { String(reflecting: type(of: $0)) } ?? "nil",
            "expectedCharacters": text.count,
            "observedCharacters": observedCharacters,
            "expectedValue": String(text.prefix(1024)),
            "observedValue": observedText,
            "valueTruncated": (value?.count ?? 0) > 1024
        ]
        if let data = try? JSONSerialization.data(withJSONObject: diagnostic, options: [.sortedKeys]) {
            let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
            attachment.name = knownPublicInvitation ? "11-http-connect-input-mismatch" : "04-public-address-input-mismatch"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }

    private func replaceText(_ field: XCUIElement, with text: String, knownPublicInvitation: Bool = false,
                         traceFirstAddressEntry: Bool = false,
                         file: StaticString = #filePath, line: UInt = #line) {
        tap(field, atCenter: true)
        if traceFirstAddressEntry { reportCheckpoint("04-address-tapped") }
        let keyboard = app.keyboards.firstMatch
        let focusDeadline = Date().addingTimeInterval(10)
        var dismissedGuide = dismissQuickPathIfPresent(until: focusDeadline)
        if !field.hasFocus && !keyboard.waitForExistence(timeout: min(2, max(0, focusDeadline.timeIntervalSinceNow)))
            && focusDeadline.timeIntervalSinceNow > 0 {
            tap(field, atCenter: true)
        }
        let keyboardReady = field.hasFocus || keyboard.waitForExistence(timeout: max(0, focusDeadline.timeIntervalSinceNow))
        dismissedGuide = dismissQuickPathIfPresent(until: focusDeadline, checkSystemScreen: traceFirstAddressEntry && keyboardReady)
            || dismissedGuide
        let readyToType = field.hasFocus || (keyboardReady && keyboard.exists)
        if !readyToType { recordPublicInputMismatch(field, expected: text, knownPublicInvitation: knownPublicInvitation, stage: "focus") }
        XCTAssertTrue(readyToType, "Tapping the native field must make text input available.", file: file, line: line)
        guard readyToType else { return }
        // WKWebView's default hit point and repeated taps can leave the caret
        // at the start without selecting text. Move to the trailing side of
        // this short, single-line address, then delete its observed characters
        // through the real keyboard and verify the empty value before typing.
        // WKWebView can report its placeholder as the value of an empty field
        // without exposing placeholderValue separately.
        let formPlaceholder = ["Joko node address": "http://192.168.1.20:4318",
                               "Trusted node invitation or public key": "ed25519:…",
                               "Pairing code": "XXXX-XXXX"][field.label] ?? ""
        let emptyValues = ["", field.placeholderValue ?? "", formPlaceholder]
        if let value = field.value as? String, !emptyValues.contains(value) {
            if field.elementType == .textView {
                // The preceding CONNECT invitation can wrap and scroll. Clear
                // its remaining visible suffix through the real caret before
                // replacing the public pin; never type over a partial draft.
                for _ in 0..<8 {
                    guard let remaining = field.value as? String, !emptyValues.contains(remaining) else { break }
                    field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.95)).tap()
                    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: remaining.count))
                }
            } else {
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
                field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
            }
            let cleared = XCTNSPredicateExpectation(predicate: NSPredicate(
                format: "exists == true AND (value == nil OR value IN %@)", argumentArray: [emptyValues]), object: field)
            let clearedResult = XCTWaiter.wait(for: [cleared], timeout: 10)
            if clearedResult != .completed {
                recordPublicInputMismatch(field, expected: text, knownPublicInvitation: knownPublicInvitation, stage: "clear")
            }
            XCTAssertEqual(clearedResult, .completed,
                           "The native field must be empty before replacement.", file: file, line: line)
        }
        if traceFirstAddressEntry { reportCheckpoint("04-address-typing") }
        field.typeText(text)
        if traceFirstAddressEntry { reportCheckpoint("04-address-typed") }
        var valueDeadline = Date().addingTimeInterval(10)
        var restoredFirstEntry = false
        var valueMatches: Bool
        repeat {
            dismissedGuide = dismissQuickPathIfPresent(until: valueDeadline,
                checkSystemScreen: traceFirstAddressEntry && (field.value as? String) != text)
                || dismissedGuide
            let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", text), object: field)
            let remaining = valueDeadline.timeIntervalSinceNow
            if remaining > 0 && (field.value as? String) != text {
                _ = XCTWaiter.wait(for: [changed], timeout: min(1, remaining))
            }
            // QuickPath can interrupt the first public address after a prefix.
            // Restore only the missing suffix once the system guide is gone.
            if traceFirstAddressEntry && dismissedGuide && !restoredFirstEntry,
               let observed = field.value as? String, observed != text {
                let prefix = emptyValues.contains(observed) ? "" : observed
                if text.hasPrefix(prefix) {
                    restoredFirstEntry = true
                    field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
                    let current = field.value as? String
                    if (current == prefix || (prefix.isEmpty && emptyValues.contains(current ?? ""))) && (field.hasFocus || keyboard.exists) {
                        field.typeText(String(text.dropFirst(prefix.count)))
                        reportCheckpoint("04-address-input-restored")
                    }
                    valueDeadline = Date().addingTimeInterval(10)
                }
            }
            valueMatches = (field.value as? String) == text
        } while !valueMatches && valueDeadline.timeIntervalSinceNow > 0
        if !valueMatches { recordPublicInputMismatch(field, expected: text, knownPublicInvitation: knownPublicInvitation, stage: "replace") }
        XCTAssertTrue(valueMatches, "The native field must contain the exact requested value.", file: file, line: line)
    }

    private func replace(_ field: XCUIElement, with text: String, knownPublicInvitation: Bool = false,
                         traceFirstAddressEntry: Bool = false,
                         file: StaticString = #filePath, line: UInt = #line) {
        replaceText(field, with: text, knownPublicInvitation: knownPublicInvitation,
                    traceFirstAddressEntry: traceFirstAddressEntry, file: file, line: line)
        // The URL keyboard's real Done accessory dismisses it. On a layout
        // without that accessory, tapping the form heading blurs the field.
        let done = app.buttons["Done"].firstMatch
        if done.exists && done.isHittable { done.tap() }
        else {
            let heading = connectionPage.staticTexts["Pair this device"].firstMatch
            tap(heading)
        }
    }

    private func waitForPendingRequest(_ port: String) throws {
        // Observe the owned server rather than cancelling before native fetch
        // has actually dispatched. This status endpoint never drives the app.
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/ci-probe-status"))
        for _ in 0..<20 {
            let complete = XCTestExpectation(description: "Read only the local probe request count")
            var pending = false
            var request = URLRequest(url: endpoint)
            request.timeoutInterval = 1
            let task = URLSession.shared.dataTask(with: request) { data, _, _ in
                if let data = data, let status = try? JSONSerialization.jsonObject(with: data) as? [String: Int] {
                    pending = status["identityRequests"] == 2
                }
                complete.fulfill()
            }
            task.resume()
            // A missed read belongs to this polling attempt. Only exhausting
            // the original loop fails the test; retire a timed-out read.
            if XCTWaiter.wait(for: [complete], timeout: 2) == .completed && pending { return }
            task.cancel()
            Thread.sleep(forTimeInterval: 0.2)
        }
        XCTFail("The second native identity request did not reach the owned local server.")
    }

    private func pdfFixtureInput(_ path: String, waitForCode: Bool = false, method: String = "GET", timeout: TimeInterval = 20) throws -> [String: String]? {
        let port = try XCTUnwrap(ProcessInfo.processInfo.environment["JOKO_CI_PROBE_PORT"])
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/\(path)"))
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            let completed = XCTestExpectation(description: "Read the owned paired task fixture")
            var input: [String: String]?
            var status: Int?
            var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
            request.httpMethod = method
            let task = URLSession.shared.dataTask(with: request) { data, response, _ in
                status = (response as? HTTPURLResponse)?.statusCode
                if let data, status == 200 {
                    input = try? JSONSerialization.jsonObject(with: data) as? [String: String]
                }
                completed.fulfill()
            }
            task.resume()
            if XCTWaiter.wait(for: [completed], timeout: 3) == .completed {
                if let input { return input }
                if status == 204 && !waitForCode { return nil }
            }
            task.cancel()
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return try XCTUnwrap(nil as [String: String]?, "The owned paired task fixture must return the expected input for \(path).")
    }

    private func visibleTextMenuAction(_ label: String, timeout: TimeInterval = 10) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        let exactLabel = NSPredicate(format: "label == %@", label)
        repeat {
            let actionInMenu = app.menuItems.matching(exactLabel).firstMatch
            let actionInApplication = app.descendants(matching: .any).matching(exactLabel).firstMatch
            for action in [actionInMenu, actionInApplication] {
                if action.exists && action.isHittable { return action }
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return nil
    }

    // The PTY view can appear while a different application window is still first
    // in the accessibility tree. Inspect the field and the Send button in their
    // own window. Never type into the WebView or another visible text field.
    private func readyTerminalInput() throws -> XCUIElement {
        let window = app.windows.containing(.button, identifier: "deviceTerminal.send").firstMatch
        let input = window.textFields.matching(identifier: "deviceTerminal.input").firstMatch
        let deadline = Date().addingTimeInterval(30)
        var previous: CGRect?
        var samples = 0, visible = 0, enabled = 0, hittable = 0
        repeat {
            samples += 1
            if let field = try? input.snapshot(), field.identifier == "deviceTerminal.input",
               !field.frame.isEmpty, !field.frame.isInfinite,
               let bounds = try? window.snapshot().frame, bounds.contains(field.frame) {
                visible += 1
                if field.isEnabled {
                    enabled += 1
                    if input.isHittable {
                        hittable += 1
                        if previous == field.frame { return input }
                        previous = field.frame
                        Thread.sleep(forTimeInterval: 0.2)
                        continue
                    }
                }
            }
            previous = nil
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
        throw NSError(domain: "JokoTerminalInput", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Terminal input did not stabilize. Samples \(samples), visible \(visible), enabled \(enabled), hittable \(hittable)."
        ])
    }

    private func verifyOriginalDeviceTerminal(_ inputs: [String: String]) throws {
        let computer = try XCTUnwrap(inputs["terminalComputer"])
        let command = try XCTUnwrap(inputs["terminalCommand"])
        let output = try XCTUnwrap(inputs["terminalOutput"])
        let menu = app.buttons.matching(NSPredicate(format: "label == %@", "Open menu"))
        wait(app.keyboards.firstMatch, "exists == false", timeout: 15)
        XCTAssertEqual(menu.count, 1, "The paired Home must expose one menu button.")
        tapPresentedButton(menu.element)
        reportCheckpoint("11-device-menu-tapped")
        let devices = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Devices")).firstMatch
        wait(devices, "exists == true AND enabled == true AND hittable == true", timeout: 15)
        reportCheckpoint("11-device-menu-visible")
        tapModelControl(devices, "paired devices")
        tapModelControl(app.buttons["Open device \(computer)"].firstMatch, "the original Desktop device")
        tapModelControl(app.buttons["Open terminal"].firstMatch, "the original Desktop terminal")
        reportCheckpoint("11-device-terminal-open-tapped")
        let input = try readyTerminalInput()
        reportCheckpoint("11-device-terminal-ready")
        tap(input, atCenter: true)
        let send = app.buttons["deviceTerminal.send"].firstMatch
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(input.hasFocus || keyboard.waitForExistence(timeout: 10), "The terminal editor must have input focus or a keyboard.")
        wait(send, "exists == true AND enabled == true AND hittable == true")
        reportCheckpoint("11-device-terminal-focused")
        // Keep the terminal editor focused. Never submit a partial command or
        // replay a write to recover a missing acknowledgement.
        var typed = ""
        while typed.count < command.count {
            let part = String(command.dropFirst(typed.count).prefix(16))
            input.typeText(part)
            typed += part
            let exact = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", typed), object: input)
            XCTAssertEqual(XCTWaiter.wait(for: [exact], timeout: 10), .completed,
                           "The terminal must preserve the first \(typed.count) characters.")
        }
        XCTAssertEqual(input.value as? String, command, "The native terminal must contain the original command exactly.")
        if keyboard.exists {
            XCTAssertLessThanOrEqual(input.frame.maxY, keyboard.frame.minY)
            XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY)
        }
        tapModelControl(send, "the native terminal Send action")
        reportCheckpoint("11-device-terminal-sent")
        let observed = app.webViews.firstMatch.descendants(matching: .any).matching(NSPredicate(
            format: "label CONTAINS %@ OR value CONTAINS %@", output, output)).firstMatch
        XCTAssertTrue(observed.waitForExistence(timeout: 25), "The original PTY bytes must reach the native terminal WebView.")
        screenshot("11-device-terminal-original-output")
        tapModelControl(app.buttons["Close terminal"].firstMatch, "close the original terminal")
        reportCheckpoint("11-device-terminal-close-tapped")
        XCTAssertTrue(app.staticTexts["Terminal ended."].firstMatch.waitForExistence(timeout: 15),
                      "The original terminal must display its closed state after the close receipt.")
        screenshot("11-device-terminal-ended")
        tapModelControl(app.buttons["deviceTerminal.back"].firstMatch, "back to the original Desktop details")
        XCTAssertTrue(app.buttons["Open terminal"].firstMatch.waitForExistence(timeout: 10))
        tapModelControl(app.buttons["Back to Devices"].firstMatch, "back to paired devices")
        tapModelControl(app.buttons["Back to Joko"].firstMatch, "back to the paired Home")
        reportCheckpoint("11-device-terminal-closed")
    }

    private func copyOriginalWorkspacePdf(_ inputs: [String: String]) throws {
        let origin = try XCTUnwrap(inputs["origin"])
        let key = try XCTUnwrap(inputs["publicKey"])
        let address = connectionPage.textFields["Joko node address"].firstMatch
        replace(address, with: origin)
        let pin = connectionPage.textViews["Trusted node invitation or public key"].firstMatch
        XCTAssertTrue(pin.waitForExistence(timeout: 10))
        replace(pin, with: key)
        reportCheckpoint("11-pdf-address-and-key-confirmed")
        let inspect = button("Check node identity")
        wait(inspect, "enabled == true")
        tap(inspect, atCenter: true)
        reportCheckpoint("11-pdf-identity-check-tapped")
        let request = button("Request pairing")
        // The verified identity enables pairing after the first pinned check.
        // Cold HTTP and Noise chunks took over a minute on the Intel runner.
        wait(request, "exists == true AND enabled == true", timeout: 120)
        // WKWebView can group the identity with the other text in its status region.
        let identityLabel = #"(?s).*\bIdentity: ios-workspace-pdf(?![A-Za-z0-9._-]).*"#
        let identity = connectionPage.descendants(matching: .any).matching(NSPredicate(
            format: "label MATCHES %@", identityLabel)).firstMatch
        if !identity.exists { connectionPage.swipeUp() }
        XCTAssertTrue(identity.waitForExistence(timeout: 10), "The owned PDF node identity was not shown after the native check.")
        reportCheckpoint("11-pdf-identity-confirmed")
        reportCheckpoint("11-pdf-pairing-available")
        tap(request, atCenter: true)
        reportCheckpoint("11-pdf-pairing-request-tapped")
        let pairing = try XCTUnwrap(pdfFixtureInput("ci-pdf-pairing-code", waitForCode: true))
        reportCheckpoint("11-pdf-pairing-code-issued")
        let code = try XCTUnwrap(pairing["code"])
        let field = connectionPage.textFields["Pairing code"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        replace(field, with: code)
        tap(button("Pair this device"))
        reportCheckpoint("11-pdf-pairing-submitted")

        let task = app.buttons["Open task Original workspace PDF task"].firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 35), "The paired home must show the original PDF task.")
        reportCheckpoint("11-pdf-paired-task-visible")
        try verifyOriginalDeviceTerminal(inputs)
        checkAppIconSelection()
        wait(task, "exists == true AND hittable == true")
        if inputs["narrowPartnerDirectory"] == "1" {
            checkNarrowPartnerDirectory(returningTo: task)
        }
        if #available(iOS 26.0, *) {
            let search = app.textFields["home.search.input"].firstMatch
            reportCheckpoint("11-home-search-waiting-for-field")
            XCTAssertTrue(search.waitForExistence(timeout: 10), "The paired Home must expose the bottom task search.")
            XCTAssertGreaterThan(search.frame.midY, task.frame.midY, "Home search must sit below the task list.")
            dismissDevelopmentNotice(overlapping: search.frame, beforeConnectionInput: false)
            wait(search, "exists == true AND hittable == true")
            search.tap()
            reportCheckpoint("11-home-search-field-tapped")
            let keyboard = app.keyboards.firstMatch
            XCTAssertTrue(keyboard.waitForExistence(timeout: 10), "Home search must bring up the native keyboard.")
            reportCheckpoint("11-home-search-keyboard-visible")
            let searchClearOfKeyboard = NSPredicate { _, _ in
                search.exists && search.isHittable && keyboard.exists && search.frame.maxY <= keyboard.frame.minY + 2
            }
            let clearance = XCTNSPredicateExpectation(predicate: searchClearOfKeyboard, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [clearance], timeout: 10), .completed, "Home search must stay above the keyboard.")
            reportCheckpoint("11-home-search-field-above-keyboard")
            let missingQuery = "no match for this fixture"
            search.typeText(missingQuery)
            wait(search, "value == '\(missingQuery)'")
            wait(task, "exists == false")
            reportCheckpoint("11-home-search-nonmatching-task-hidden")
            search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: missingQuery.count))
            search.typeText("workspace PDF")
            wait(search, "value == 'workspace PDF'")
            reportCheckpoint("11-home-search-matching-query-entered")
            let resultReady = NSPredicate { _, _ in
                guard keyboard.exists, task.exists, task.isEnabled, task.isHittable else { return false }
                return !task.frame.isEmpty && task.frame.maxY <= keyboard.frame.minY + 2
                    && search.frame.maxY <= keyboard.frame.minY + 2
            }
            let result = XCTNSPredicateExpectation(predicate: resultReady, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [result], timeout: 15), .completed,
                           "Search must expose the selectable original task and keep the search field above the open native keyboard.")
            screenshot("11-home-search-above-keyboard")
        }
        tap(task)
        reportCheckpoint("11-pdf-original-task-tapped")
        let title = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@", "Original workspace PDF task")).firstMatch
        let files = app.buttons["Files"].firstMatch
        let roleRetry = app.buttons["task.header-role.retry"].firstMatch
        let partnerRetry = app.buttons["task.partner-read.retry"].firstMatch
        let retries = [roleRetry, partnerRetry]
        let filesReady = { title.exists && files.exists && files.isEnabled && files.isHittable }
        let taskRead = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            filesReady() || retries.contains(where: { $0.exists && $0.isHittable })
        }, object: nil)
        if XCTWaiter.wait(for: [taskRead], timeout: 60) != .completed {
            let exists = files.exists
            XCTFail("The paired app must make the task Files action available or show a read recovery action. Title: \(title.exists), Files exists: \(exists), enabled: \(exists && files.isEnabled), hittable: \(exists && files.isHittable), header retry: \(roleRetry.exists), Partner retry: \(partnerRetry.exists).")
        }
        if !filesReady() && retries.contains(where: { $0.exists && $0.isHittable }) {
            screenshot("11-pdf-task-read-retried")
            // The task has native recovery buttons. A read may finish while
            // capturing the screenshot. Never scroll the old connection WebView
            // or reuse a retry button's coordinates after it has disappeared.
            for (button, checkpoint) in [(roleRetry, "11-pdf-header-role-retry-tapped"),
                                         (partnerRetry, "11-pdf-partner-read-retry-tapped")] {
                if filesReady() { break }
                guard button.exists && button.isEnabled && button.isHittable else { continue }
                button.tap()
                reportCheckpoint(checkpoint)
            }
        }
        XCTAssertTrue(title.waitForExistence(timeout: 35), "The paired app must open the original task.")
        let filesAvailable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in filesReady() }, object: nil)
        if XCTWaiter.wait(for: [filesAvailable], timeout: 45) != .completed {
            let exists = files.exists
            XCTFail("Original task Files stayed unavailable. Title: \(title.exists), Files exists: \(exists), enabled: \(exists && files.isEnabled), hittable: \(exists && files.isHittable), header retry: \(roleRetry.exists), Partner retry: \(partnerRetry.exists).")
        }
        reportCheckpoint("11-pdf-task-opened")
        // This reply contains only the Workspace link. Fabric can expose its
        // label on the native paragraph covering the full line.
        func openReferencePdf(firstOpen: Bool) {
            let link = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Reference PDF")).firstMatch
            XCTAssertTrue(link.waitForExistence(timeout: 25), "The original task must display its Workspace PDF link.")
            // Returning from another document can move the paragraph while
            // the task restores its history. Tap once at the settled glyphs.
            waitForStableLayout(link, requireButton: true)
            XCTAssertTrue(title.exists && link.isHittable)
            if firstOpen { reportCheckpoint("11-pdf-task-link-visible") }
            let leadingEdge = link.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            leadingEdge.withOffset(CGVector(dx: min(24, link.frame.width / 2), dy: 0)).tap()
        }
        openReferencePdf(firstOpen: true)
        reportCheckpoint("11-pdf-task-link-tapped")
        let word = app.webViews.staticTexts["Quartz"].firstMatch
        XCTAssertTrue(word.waitForExistence(timeout: 60), "The actual PDF page must expose the Quartz text span.")
        waitForStableLayout(word)
        XCTAssertTrue(word.isHittable)
        XCTAssertLessThan(word.frame.width, app.windows.firstMatch.frame.width / 2)
        XCTAssertTrue(app.staticTexts["manual.pdf"].firstMatch.exists, "The preview must show the original Workspace file name.")
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "Fit PDF pages to width")).count, 1)
        screenshot("11-original-workspace-pdf")
        // The opener is a native toolbar button. The search form it opens belongs to the PDF WebView.
        let openFind = app.buttons.matching(NSPredicate(format: "label == %@", "Find in PDF"))
        XCTAssertEqual(openFind.count, 1, "The PDF toolbar must expose one Find action before opening search.")
        let pdfWindows = app.windows.containing(.button, identifier: "Back to Files")
        XCTAssertEqual(pdfWindows.count, 1, "The original workspace PDF must occupy one Files window.")
        let pdfWindow = pdfWindows.element
        let showDetails = pdfWindow.buttons["Show file details"]
        let hideDetails = pdfWindow.buttons["Hide file details"]
        tapPresentedButton(showDetails, in: pdfWindow)
        wait(hideDetails, "exists == true AND hittable == true")
        let shareFile = pdfWindow.buttons["Share manual.pdf"]
        wait(shareFile, "exists == true AND hittable == true")
        for text in ["manual.pdf", "docs/manual.pdf"] {
            let item = pdfWindow.descendants(matching: .any).matching(NSPredicate(
                format: "label == %@ OR value == %@", text, text)).firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 10), "The original Workspace file details must include \(text).")
            XCTAssertTrue(pdfWindow.frame.contains(item.frame) && !item.frame.isEmpty)
            XCTAssertGreaterThan(item.frame.width, 2 * item.frame.height)
            XCTAssertLessThanOrEqual(item.frame.maxY, shareFile.frame.minY)
        }
        screenshot("11-workspace-file-details")
        tapPresentedButton(hideDetails, in: pdfWindow)
        wait(showDetails, "exists == true AND hittable == true")
        waitForStableLayout(word)
        XCTAssertTrue(word.isHittable)
        let toolbarFind = pdfWindow.buttons.matching(identifier: "files.pdf.find")
        XCTAssertEqual(toolbarFind.count, 1, "The Files window must own one PDF Find toolbar button.")
        let findButton = toolbarFind.element
        // WebKit can expose multiple ancestor WebViews for the same text.
        // Match the native reader and the actual word inside that reader.
        let readers = pdfWindow.descendants(matching: .any).matching(identifier: "files.pdf.viewer")
        XCTAssertEqual(readers.count, 1, "The Files window must own exactly one PDF reader.")
        let originalReader = readers.element
        let spans = originalReader.staticTexts.matching(identifier: "Quartz")
        XCTAssertEqual(spans.count, 1, "The original PDF reader must own one Quartz span.")
        XCTAssertEqual(spans.element.frame, word.frame, "Find must belong to the PDF containing the visible word.")
        let closeFind = originalReader.buttons["Close"].firstMatch
        dismissDevelopmentNotice(overlapping: openFind.element.frame, beforeConnectionInput: false)
        // Find is a toggle. A late WebView accessibility update does not mean
        // that the first tap was lost. A second tap would close the same form.
        let findField = originalReader.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND (elementType == %d OR elementType == %d)", "Find in PDF",
            XCUIElement.ElementType.searchField.rawValue, XCUIElement.ElementType.textField.rawValue)).firstMatch
        func openSearch(first: Bool) {
            wait(findButton, "exists == true AND enabled == true AND hittable == true AND selected == false", timeout: 15)
            // After closing WebKit's search, the native selection can clear
            // before the accessibility label returns to the toolbar button.
            let closed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                openFind.count == 1 && toolbarFind.count == 1 && findButton.label == "Find in PDF"
                    && !findButton.isSelected && !findField.exists && !closeFind.exists
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 10), .completed,
                           "The original toolbar must be the only closed Find action. First opening: \(first)")
            waitForStableLayout(findButton, in: pdfWindow, requireButton: true)
            XCTAssertEqual(openFind.count, 1, "The PDF must show one closed Find action before each opening.")
            let frame = findButton.frame
            let bounds = pdfWindow.frame
            XCTAssertEqual(openFind.element.frame, frame)
            XCTAssertTrue(bounds.contains(frame) && !frame.isEmpty && frame.maxY <= originalReader.frame.minY)
            pdfWindow.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                dx: frame.midX - bounds.minX, dy: frame.midY - bounds.minY)).press(forDuration: 0.12)
            if first { reportCheckpoint("11-pdf-find-tapped") }
            let opened = closeFind.waitForExistence(timeout: 14)
            XCTAssertTrue(opened, "PDF Find first=\(first) frame=\(frame) reader=\(originalReader.exists) field=\(findField.exists) selected=\(findButton.isSelected)")
            wait(findButton, "exists == true AND selected == true")
            if first { reportCheckpoint("11-pdf-find-opened") }
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(
                format: "exists == true AND enabled == true AND hittable == true"), object: findField)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 10), .completed,
                "PDF Find first=\(first) reader=\(originalReader.exists) close=\(closeFind.exists) field=\(findField.exists) buttons=\(openFind.count)")
        }
        openSearch(first: true)
        findField.tap()
        findField.typeText("quartz")
        wait(findField, "value ==[c] 'quartz'")
        tap(originalReader.buttons["Find in PDF"].firstMatch, atCenter: true)
        reportCheckpoint("11-pdf-find-submitted")
        let matches = originalReader.descendants(matching: .any).matching(NSPredicate(
            format: "label CONTAINS %@ OR value == %@", "Matching pages (1)", "Matching pages (1)")).firstMatch
        XCTAssertTrue(matches.waitForExistence(timeout: 10), "The PDF reader must report a single matching page for Quartz.")
        tap(closeFind, atCenter: true)
        wait(findField, "exists == false")
        wait(findButton, "exists == true AND selected == false")
        wait(matches, "exists == false")
        // Reopening Find must restore the completed search without another submission.
        openSearch(first: false)
        wait(findField, "value ==[c] 'quartz'")
        XCTAssertTrue(matches.waitForExistence(timeout: 10))
        screenshot("11-pdf-find-result")
        tap(closeFind, atCenter: true)
        wait(findField, "exists == false")
        wait(findButton, "exists == true AND selected == false")
        let backToFiles = app.buttons["Back to Files"].firstMatch
        XCTAssertTrue(backToFiles.isHittable)
        // The header already has 16 points of padding, and the portrait status bar adds at least 20.
        XCTAssertGreaterThanOrEqual(backToFiles.frame.minY - app.windows.firstMatch.frame.minY, 36,
                                    "The PDF preview header must clear the iPhone status bar.")
        waitForStableLayout(word)
        XCTAssertTrue(word.isHittable)
        let wordCenter = word.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        wordCenter.press(forDuration: 0.8)
        screenshot("12-pdf-word-held")
        var copy = visibleTextMenuAction("Copy", timeout: 2)
        if copy == nil {
            // Tapping the selected text can reveal the iOS editing menu.
            wordCenter.tap()
            copy = visibleTextMenuAction("Copy")
        }
        _ = try XCTUnwrap(copy, "The system text menu must offer Copy.")
        screenshot("12-native-pdf-selection", reportProgress: false)
        // The native editing menu is transient. Resolve it again after capturing it and
        // tap it before the progress request or the WebView's scrolling helper can dismiss it.
        copy = visibleTextMenuAction("Copy", timeout: 2)
        if copy == nil {
            wordCenter.tap()
            copy = visibleTextMenuAction("Copy")
        }
        try XCTUnwrap(copy, "The system Copy action must be visible when tapped.").tap()
        reportCheckpoint("12-native-pdf-selection")
        reportCheckpoint("12-native-pdf-copy-tapped")

        // Native navigation can expose the next accessibility tree while the
        // previous screen is still leaving. Never scroll through that screen
        // to locate a control on the original task.
        dismissDevelopmentNotice(overlapping: backToFiles.frame, beforeConnectionInput: false)
        tapPresentedButton(backToFiles)
        reportCheckpoint("12-native-pdf-back-to-files")
        let backToTask = app.buttons["Back to Task"].firstMatch
        tapPresentedButton(backToTask)
        reportCheckpoint("12-native-pdf-back-to-task")
        waitForTaskRead("Original workspace PDF task", timeout: 25)
        // Focus the original task's measured native editor surface. WebKit
        // can expose the textbox only after focus following a PDF selection.
        let taskWindows = app.windows.containing(.button, identifier: "task.header.back")
        let taskWindow = taskWindows.firstMatch
        let surfaces = taskWindow.descendants(matching: .any).matching(identifier: "task.composer.editor")
        let surface = surfaces.firstMatch
        wait(surface, "exists == true AND enabled == true AND hittable == true", timeout: 25)
        dismissDevelopmentNotice(overlapping: surface.frame, beforeConnectionInput: false)
        waitForStableLayout(surface, in: taskWindow, requireButton: true)
        XCTAssertEqual(taskWindows.count, 1)
        XCTAssertEqual(surfaces.count, 1)
        XCTAssertEqual(taskWindow.descendants(matching: .any).matching(identifier: "task.header.title").element.label,
                       "Original workspace PDF task")
        XCTAssertTrue(title.exists, "The original task must still own the PDF paste target.")
        XCTAssertFalse(app.staticTexts["Input requests are temporarily unavailable."].firstMatch.exists)
        reportCheckpoint("12-native-pdf-task-ready")
        surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        reportCheckpoint("12-native-pdf-editor-tapped")
        // WebKit can publish the focused textbox and its keyboard in separate
        // accessibility updates. Bind the keyboard check to the settled editor.
        let composer = taskMessageEditors(in: taskWindow).firstMatch
        waitForTaskRead("Original workspace PDF task", composer: composer, timeout: 25)
        waitForStableLayout(composer, in: taskWindow, requireButton: true)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "The task composer must enter text editing before the paste gesture.")
        XCTAssertTrue(title.exists && surface.frame.intersects(composer.frame) && composer.isEnabled && composer.isHittable,
                      "The original task must have an active and exposed message editor.")
        composer.press(forDuration: 0.8)
        let paste = try XCTUnwrap(visibleTextMenuAction("Paste"), "The system text menu must offer Paste.")
        paste.tap()
        let allowPaste = app.alerts.buttons["Allow Paste"].firstMatch
        if allowPaste.waitForExistence(timeout: 2) { allowPaste.tap() }
        wait(composer, "value == 'Quartz'")
        XCTAssertEqual(composer.value as? String, "Quartz")
        screenshot("13-pdf-word-pasted")
        try checkPairedDraftRevisions(composer, title: title)
        try checkProtectedWorkspacePdf(returningTo: "Original workspace PDF task")
        let change = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/revise", method: "POST"))
        XCTAssertEqual(change["verified"], "true", "The paired node must replace the PDF at the original path.")
        openReferencePdf(firstOpen: false)
        let revised = app.webViews.staticTexts["Cobalt"].firstMatch
        wait(revised, "exists == true AND hittable == true", timeout: 30)
        // The composer may still contain the pasted word in another WebView.
        let reader = app.webViews.containing(.staticText, identifier: "Cobalt").firstMatch
        XCTAssertTrue(reader.staticTexts["Creek"].firstMatch.exists)
        XCTAssertFalse(reader.staticTexts["Quartz"].firstMatch.exists)
        XCTAssertTrue(app.staticTexts["manual.pdf"].firstMatch.exists)
        screenshot("reopened-workspace-pdf")
        // The text layer is available before the revised preview finishes
        // mounting its toolbar. Leave only the window presenting this PDF.
        XCTAssertEqual(pdfWindows.count, 1)
        let closeRevised = pdfWindow.buttons.matching(identifier: "Back to Files").element
        waitForStableLayout(revised, in: pdfWindow)
        tapPresentedButton(closeRevised, in: pdfWindow)
        wait(pdfWindows.firstMatch, "exists == false", timeout: 15)
        tapPresentedButton(app.buttons["Back to Task"].firstMatch)
        _ = activeTaskTimeline("Original workspace PDF task")
        let reopened = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/reopened", method: "POST"))
        XCTAssertEqual(reopened["verified"], "true", "Reading the changed PDF must leave the original Runs intact.")
        try checkWorkspaceDiagram(returningTo: "Original workspace PDF task")
        try checkWorkspaceHtml(returningTo: "Original workspace PDF task")
        try checkPrivateInput()
        try checkPairedModelFavorites()
        try checkPairedExternalImport()
        try checkOriginalRuntimeHandoff()
        try checkImportedWallpaper()
        try checkOriginalGroups()
        try checkPairedComputers()
    }

    // The compact system sheet renders its filename as part of the preview.
    // Match the visible UUID prefix to the file hashed while this sheet is open.
    private func loginQrHeader(_ prefix: String, bounds: CGRect) -> CGRect? {
        guard let screenshot = XCUIScreen.main.screenshot().image.cgImage else { return nil }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        do { try VNImageRequestHandler(cgImage: screenshot).perform([request]) }
        catch { return nil }
        let matches = (request.results ?? []).filter { line in
            line.boundingBox.maxY < 0.5 && line.topCandidates(3).contains {
                $0.string.lowercased().hasPrefix(prefix.lowercased())
            }
        }
        guard matches.count == 1, let box = matches.first?.boundingBox else { return nil }
        return CGRect(x: bounds.minX + box.minX * bounds.width, y: bounds.minY + (1 - box.maxY) * bounds.height,
                      width: box.width * bounds.width, height: box.height * bounds.height)
    }

    private func checkPrivateInput() throws {
        let title = "Original workspace PDF task"
        func observe(_ phase: String) throws {
            let result = try XCTUnwrap(pdfFixtureInput("ci-private-input/\(phase)", method: "POST"))
            XCTAssertEqual(result["verified"], "true", "The original task failed private verification at \(phase).")
        }
        func action(_ label: String) throws -> XCUIElement {
            // The card behind the modal shares its labels. Only the exposed
            // modal action may be used for a verification decision.
            let buttons = app.buttons.matching(NSPredicate(format: "label == %@", label))
            var previous: CGRect?
            var exposed: XCUIElement?
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                let hits = buttons.allElementsBoundByIndex.filter { $0.isEnabled && $0.isHittable }
                guard hits.count == 1, let button = hits.first else { previous = nil; return false }
                let frame = button.frame
                guard !frame.isEmpty, !frame.isInfinite, self.app.windows.firstMatch.frame.contains(frame) else {
                    previous = nil
                    return false
                }
                defer { previous = frame }
                guard previous == frame else { return false }
                exposed = button
                return true
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 25), .completed, "Expected one active \(label) control.")
            return try XCTUnwrap(exposed)
        }
        func safe(_ node: XCUIElementSnapshot) -> Bool {
            let text = [node.label, node.identifier, node.value as? String ?? ""]
            return !text.contains(where: { $0.contains("fixture-only") }) && node.children.allSatisfy(safe)
        }
        func verifyDialog() throws {
            _ = try action("Current sign-in QR code")
            _ = try action("Open on this device · accounts.google.com")
            _ = try action("Refresh step")
            _ = try action("Check account")
            _ = try action("Cancel input")
            for label in ["Copy QR content", "Copy QR image", "Share QR image"] {
                XCTAssertFalse(app.buttons[label].firstMatch.exists)
            }
            let tree = try app.snapshot()
            XCTAssertTrue(safe(tree), "Private challenge data must stay out of accessibility text.")
        }
        waitForTaskRead(title, timeout: 20)
        try observe("start")
        try verifyDialog()
        screenshot("private-input-open")
        try action("Check account").tap()
        try observe("checked")
        try verifyDialog()
        screenshot("private-input-checked")
        try action("Cancel input").tap()
        try observe("cancelled")
        for label in ["Check account", "Cancel input", "Current sign-in QR code"] {
            wait(app.buttons[label].firstMatch, "exists == false", timeout: 25)
        }
        waitForTaskRead(title, composer: taskMessageEditors.firstMatch, timeout: 20)
        XCTAssertFalse(app.staticTexts["Input requests are temporarily unavailable."].firstMatch.exists)
        screenshot("private-input-cancelled")

        try observe("login")
        wait(app.staticTexts["Sign in to Garden"].firstMatch, "exists == true", timeout: 20)
        try action("View sign-in QR code").tap()
        _ = try action("Copy QR image")
        XCTAssertFalse(app.buttons["Check account"].firstMatch.exists)
        let dialogCloseFrame = try action("Close").frame
        let share = try action("Share QR image")
        share.tap()
        // Inspect the system sheet without activating any destination. The
        // supervisor hashes the app-container JPEG both here and after dismissal.
        let activities = app.descendants(matching: .any).matching(NSPredicate(
            format: "label IN %@ OR identifier IN %@", ["Save Image", "Copy Photo", "Copy", "Save to Files"],
            ["com.apple.UIKit.activity.SaveToCameraRoll", "com.apple.DocumentManagerUICore.SaveToFiles"]))
        let sheet = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            !share.isHittable && activities.allElementsBoundByIndex.contains { $0.isHittable && $0.isEnabled }
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [sheet], timeout: 25), .completed, "Expected the system image share sheet.")
        let preview = try XCTUnwrap(pdfFixtureInput("ci-login-qr-preview", method: "POST"))
        let prefix = try XCTUnwrap(preview["prefix"])
        guard prefix.count == 16, prefix.hasPrefix("qr-") else {
            XCTFail("Missing the original JPEG identity while the system chooser was open.")
            return
        }
        screenshot("login-qr-chooser")
        let window = app.windows.firstMatch
        let bounds = window.frame
        let close = app.buttons.matching(NSPredicate(format: "label IN %@", ["Close", "Cancel", "Close share sheet"]))
            .allElementsBoundByIndex.filter { $0.isEnabled && $0.isHittable && $0.frame != dialogCloseFrame }
        if close.count == 1 {
            close[0].tap()
        } else {
            // The compact sheet puts the activity row against the bottom edge.
            // Verify its QR file header and tap the empty backdrop above it.
            let compact = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                guard !share.isHittable, let frame = self.loginQrHeader(prefix, bounds: bounds),
                      !frame.isEmpty, bounds.contains(frame), frame.minY > bounds.midY else { return false }
                return activities.allElementsBoundByIndex.contains {
                    $0.isEnabled && $0.isHittable && $0.frame.minY >= frame.maxY
                } && window.frame == bounds && self.loginQrHeader(prefix, bounds: bounds) == frame
            }, object: nil)
            guard XCTWaiter.wait(for: [compact], timeout: 10) == .completed else {
                XCTFail("Expected the original QR file above a visible system activity on the compact share sheet.")
                return
            }
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).tap()
        }
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            !activities.allElementsBoundByIndex.contains { $0.isHittable }
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 20), .completed, "The image share sheet must close.")
        _ = try action("Share QR image")
        _ = try action("Copy QR image")
        screenshot("login-qr-returned")
        try action("Close").tap()
        try observe("returned")
        wait(app.buttons["View sign-in QR code"].firstMatch, "exists == false", timeout: 20)
        waitForTaskRead(title, composer: taskMessageEditors.firstMatch, timeout: 20)
    }

    private func checkAutomationDraft() {
        let menu = app.buttons["Open menu"].firstMatch
        let newDraft = app.buttons["New"].firstMatch
        let close = app.buttons["Close editor"].firstMatch
        let name = app.textFields["Automation name"].firstMatch
        let clean = app.staticTexts["No unsaved changes"].firstMatch
        let dirty = app.staticTexts["Unsaved changes"].firstMatch
        let alert = app.alerts["Discard Automation draft?"].firstMatch
        tapModelControl(menu, "the paired Home menu")
        tapModelControl(app.buttons["Automations"].firstMatch, "Automations")
        tapModelControl(newDraft, "the first Automation draft")
        waitForStableLayout(clean)
        tapModelControl(close, "leave a clean editor")
        waitForStableLayout(newDraft, requireButton: true)
        XCTAssertFalse(alert.exists)
        tapModelControl(newDraft, "the second Automation draft")
        tapModelControl(app.buttons["PR gatekeeper"].firstMatch, "the PR template")
        waitForStableLayout(dirty)
        tapModelControl(close, "request to discard the modified draft")
        waitForStableLayout(alert)
        screenshot("ios-automation-keep")
        tapModelControl(alert.buttons["Keep editing"].firstMatch, "Keep editing")
        wait(alert, "exists == false")
        waitForStableLayout(dirty)
        wait(name, "exists == true AND value == 'PR gatekeeper'")
        let title = app.staticTexts["New Automation"].firstMatch
        waitForStableLayout(title)
        let start = title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let end = start.withOffset(CGVector(dx: 0, dy: app.windows.firstMatch.frame.height * 0.35))
        start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.1)
        waitForStableLayout(alert)
        screenshot("ios-automation-discard")
        tapModelControl(alert.buttons["Discard"].firstMatch, "Discard")
        wait(alert, "exists == false")
        tapModelControl(newDraft, "a fresh Automation draft after discard")
        waitForStableLayout(clean)
        wait(name, "exists == true AND enabled == true")
        XCTAssertNotEqual(name.value as? String, "PR gatekeeper")
        XCTAssertFalse(dirty.exists)
        tapModelControl(close, "leave the reopened clean editor")
        waitForStableLayout(newDraft, requireButton: true)
        tapModelControl(app.buttons["Back"].firstMatch, "Home from Automations")
        waitForStableLayout(menu, requireButton: true)
    }

    private func checkPairedComputers() throws {
        func observe(_ phase: String, timeout: TimeInterval = 45) throws -> [String: String] {
            let result = try XCTUnwrap(pdfFixtureInput("ci-computer/\(phase)", method: "POST", timeout: timeout))
            XCTAssertEqual(result["verified"], "true", "The additional computer must confirm \(phase).")
            return result
        }
        func press(_ label: String) {
            tapModelControl(app.buttons[label].firstMatch, label)
        }
        let directoryBack = app.buttons.matching(identifier: "partnerDirectory.back").firstMatch
        wait(directoryBack, "exists == true AND hittable == true")
        tapModelControl(directoryBack, "the Partner directory's Back action")
        wait(app.buttons["Open menu"].firstMatch, "exists == true AND hittable == true")
        checkAutomationDraft()
        let inputs = try observe("prepare", timeout: 120)
        let origin = try XCTUnwrap(inputs["origin"])
        let original = try XCTUnwrap(inputs["original"])
        let key = try XCTUnwrap(inputs["publicKey"])
        let server = try XCTUnwrap(inputs["serverId"])
        let title = try XCTUnwrap(inputs["title"])
        let ledger = try XCTUnwrap(inputs["ledger"])
        let packageName = try XCTUnwrap(inputs["extension"])
        let availablePackage = try XCTUnwrap(inputs["availablePackage"])
        XCTAssertNotEqual(origin, original)
        press("Open menu")
        press("Switch or add Joko node")
        tap(tab("Add Joko node"), atCenter: true)
        tap(button("Manual configuration"), atCenter: true)
        let https = connectionPage.switches["HTTPS / WSS"].firstMatch
        tap(https)
        wait(https, "value == '1'")
        replace(connectionPage.textFields["Joko node address"].firstMatch, with: origin)
        replace(connectionPage.textViews["Trusted node invitation or public key"].firstMatch, with: key)
        tap(button("Check node identity"), atCenter: true)
        let request = button("Request pairing")
        wait(request, "exists == true AND enabled == true", timeout: 120)
        let identity = connectionPage.descendants(matching: .any).matching(NSPredicate(
            format: "label CONTAINS %@", "Identity: " + server)).firstMatch
        if !identity.exists { connectionPage.swipeUp() }
        XCTAssertTrue(identity.waitForExistence(timeout: 10))
        tap(request, atCenter: true)
        let code = try XCTUnwrap(try observe("pair")["code"])
        replace(connectionPage.textFields["Pairing code"].firstMatch, with: code)
        tap(button("Pair this device"))
        let task = app.buttons["Open task " + title].firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 45))

        press("Open menu")
        press("Settings")
        let usage = app.buttons["Usage and quotas"].firstMatch
        for _ in 0..<7 where !usage.exists || !usage.isHittable { app.swipeUp() }
        tapModelControl(usage, "Usage and quotas")
        func computer(_ address: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", " · " + address)).firstMatch
        }
        XCTAssertTrue(computer(original).waitForExistence(timeout: 10))
        XCTAssertTrue(computer(origin).exists)
        press("All paired computers")
        XCTAssertTrue(app.staticTexts["Today’s tokens"].firstMatch.waitForExistence(timeout: 20))
        func usageReceipt(_ address: String) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", " · " + address + " · ")).firstMatch
        }
        for address in [original, origin] {
            XCTAssertTrue(usageReceipt(address).waitForExistence(timeout: 25), "The original computer must return a timestamped usage receipt.")
        }
        screenshot("usage-all")
        tapModelControl(computer(origin), "the additional computer's ledger")
        wait(usageReceipt(original), "exists == false")
        wait(usageReceipt(origin), "exists == true", timeout: 25)
        let tokens = app.staticTexts[ledger].firstMatch
        XCTAssertTrue(tokens.waitForExistence(timeout: 20))
        for _ in 0..<4 where !tokens.isHittable { app.swipeUp() }
        wait(tokens, "hittable == true")
        screenshot("usage-source")

        let automatic = app.buttons["Choose automatically"].firstMatch
        for _ in 0..<4 where !automatic.isHittable { app.swipeDown() }
        tapModelControl(automatic, "automatic usage from the seven-day ledger")
        let grant = app.buttons["Let widgets choose among these computers"].firstMatch
        XCTAssertTrue(grant.waitForExistence(timeout: 25))
        wait(usageReceipt(original), "exists == false")
        wait(usageReceipt(origin), "exists == true")
        XCTAssertTrue(tokens.waitForExistence(timeout: 20))
        for _ in 0..<5 where !tokens.isHittable { app.swipeUp() }
        wait(tokens, "hittable == true")
        screenshot("usage-automatic")
        for _ in 0..<4 where !grant.isHittable { app.swipeUp() }
        tapModelControl(grant, "the two-computer widget permission")
        let approved = app.staticTexts["Choose automatically · 2"].firstMatch
        XCTAssertTrue(approved.waitForExistence(timeout: 15))
        for _ in 0..<6 where !approved.isHittable { app.swipeDown() }
        wait(approved, "hittable == true")
        let widget = try XCTUnwrap(try pdfFixtureInput("ci-widget-usage", method: "POST", timeout: 30))
        XCTAssertEqual(widget["verified"], "true", "WidgetKit must receive only the chosen computer’s original daily ledger.")
        screenshot("usage-widget-sources")
        press("Back to Settings")
        press("Back to Joko")

        press("Open menu")
        press("Extensions")
        XCTAssertTrue(app.buttons["All computers"].firstMatch.waitForExistence(timeout: 15))
        wait(app.buttons["Refresh Extensions"].firstMatch, "exists == true AND enabled == true", timeout: 30)
        let installed = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label ENDSWITH %@",
            "View " + packageName + " on ", origin)).firstMatch
        wait(installed, "exists == true AND enabled == true AND hittable == true", timeout: 30)
        let packageRow = installed.identifier
        XCTAssertTrue(packageRow.hasPrefix("extensions.computer."))
        screenshot("extensions-all")
        _ = try observe("catalog-interrupt")
        press("Refresh Extensions")
        let unavailable = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Unavailable: ")).firstMatch
        let reconnect = app.buttons.matching(identifier: "extensions.connect").firstMatch
        wait(unavailable, "exists == true", timeout: 30)
        wait(reconnect, "exists == true AND enabled == true AND hittable == true")
        wait(app.buttons["Refresh Extensions"].firstMatch, "exists == true AND enabled == true", timeout: 30)
        wait(installed, "exists == true AND enabled == true AND hittable == true")
        XCTAssertEqual(installed.identifier, packageRow)
        screenshot("extensions-unavailable")
        tapModelControl(reconnect, "open saved computers from the unavailable catalog")
        let selectedSaved = tabQuery("Saved nodes").matching(NSPredicate(format: "value == %@", "1")).firstMatch
        wait(selectedSaved, "exists == true", timeout: 20)
        wait(connectionPage.buttons["Recheck"].firstMatch, "exists == true")
        _ = try observe("catalog-restore")
        press("Back to Joko")
        wait(app.buttons["All computers"].firstMatch, "exists == true")
        wait(app.buttons["Refresh Extensions"].firstMatch, "exists == true AND enabled == true", timeout: 30)
        wait(installed, "exists == true AND enabled == true AND hittable == true", timeout: 30)
        XCTAssertFalse(unavailable.exists)
        XCTAssertFalse(reconnect.exists)
        _ = try observe("catalog-recovered")
        screenshot("extensions-restored")
        XCTAssertEqual(installed.identifier, packageRow)
        let allComputers = app.buttons["All computers"].firstMatch
        wait(allComputers, "exists == true AND hittable == true")
        let stripY = (allComputers.frame.midY - app.frame.minY) / app.frame.height
        func filterComputer(_ address: String?, verifyOnly: Bool = false) {
            let item = address.map { value in
                app.buttons.matching(NSPredicate(format: "label ENDSWITH %@ AND NOT (label BEGINSWITH %@)",
                    " · " + value, "View ")).firstMatch
            } ?? allComputers
            let left = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: stripY))
            let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: stripY))
            for _ in 0..<4 where !item.exists || !item.isHittable {
                let start = address == nil ? left : right
                start.press(forDuration: 0.1, thenDragTo: address == nil ? right : left, withVelocity: .slow, thenHoldForDuration: 0.2)
            }
            wait(item, "exists == true AND enabled == true AND hittable == true")
            if !verifyOnly { item.tap() }
            wait(item, "selected == true")
        }
        let offered = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label ENDSWITH %@",
            "View " + availablePackage + " on ", origin)).firstMatch
        filterComputer(original)
        press("Browse available Extensions")
        wait(app.buttons["Show installed Extensions"].firstMatch, "exists == true AND enabled == true")
        wait(app.buttons["Refresh Extensions"].firstMatch, "enabled == true", timeout: 30)
        XCTAssertFalse(installed.exists)
        XCTAssertFalse(offered.exists)
        XCTAssertFalse(unavailable.exists)
        let target = app.buttons.matching(identifier: "extensions.market.target").firstMatch
        wait(target, "exists == true AND enabled == true AND hittable == true")
        XCTAssertTrue(target.label.hasSuffix(" · " + original))
        target.tap()
        let otherMarket = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label ENDSWITH %@",
            "Browse on ", " · " + origin)).firstMatch
        wait(otherMarket, "exists == true AND enabled == true AND hittable == true")
        otherMarket.tap()
        wait(offered, "exists == true AND enabled == true AND hittable == true", timeout: 30)
        XCTAssertTrue(target.label.hasSuffix(" · " + origin))
        XCTAssertFalse(installed.exists)
        XCTAssertFalse(unavailable.exists)
        press("Category Productivity")
        wait(app.buttons["Category Productivity"].firstMatch, "selected == true")
        XCTAssertTrue(offered.isHittable)
        XCTAssertFalse(installed.exists)
        screenshot("extensions-market")
        press("Show installed Extensions")
        wait(allComputers, "exists == true")
        filterComputer(original, verifyOnly: true)
        XCTAssertFalse(installed.exists)
        XCTAssertFalse(offered.exists)
        filterComputer(nil)
        filterComputer(origin)
        press("Browse available Extensions")
        wait(offered, "exists == true AND enabled == true AND hittable == true", timeout: 30)
        XCTAssertTrue(target.label.hasSuffix(" · " + origin))
        XCTAssertFalse(installed.exists)
        XCTAssertFalse(unavailable.exists)
        press("Show installed Extensions")
        wait(installed, "exists == true AND enabled == true AND hittable == true", timeout: 30)
        XCTAssertEqual(installed.identifier, packageRow)
        XCTAssertFalse(offered.exists)
        _ = try observe("catalog-browsed")
        tapModelControl(installed, "the additional computer's package")
        XCTAssertTrue(app.staticTexts[packageName].firstMatch.waitForExistence(timeout: 15))
        let source = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", " · " + origin + " · ")).firstMatch
        XCTAssertTrue(source.waitForExistence(timeout: 15), "The package detail must belong to the selected computer.")
        let removal = app.buttons["Remove package"].firstMatch
        wait(removal, "exists == true AND enabled == true", timeout: 15)
        for _ in 0..<5 where !removal.isHittable { app.swipeUp() }
        wait(removal, "hittable == true")
        screenshot("extension-source")
        press("Back to Extensions")
        press("Back")

        tapModelControl(task, "the second computer's task")
        let composer = taskMessageEditors.firstMatch
        waitForTaskRead(title, composer: composer, timeout: 25)
        _ = try observe("view")
        try focusTaskEditor(title: title, checkpoint: "diagnostics")
        composer.typeText("Check my connection")
        wait(composer, "value == 'Check my connection'")
        press("Send")
        reportCheckpoint("diagnostics-sent")
        _ = try observe("prompt")
        _ = try observe("request", timeout: 75)
        let purpose = app.staticTexts["Check the connection on this phone."].firstMatch
        XCTAssertTrue(purpose.waitForExistence(timeout: 45), "The phone must show the exact purpose from the second computer.")
        wait(purpose, "hittable == true")
        reportCheckpoint("diagnostics-purpose")
        let autoStop = app.switches["Stop recording automatically after 24 hours"].firstMatch
        wait(autoStop, "exists == true AND value == '1'")
        reportCheckpoint("diagnostics-auto-stop")
        press("Enable recording")
        let consent = app.buttons["Share diagnostics"].firstMatch
        wait(consent, "exists == true AND enabled == true")
        XCTAssertTrue(app.staticTexts["Since recording started"].firstMatch.waitForExistence(timeout: 10), "Show the consented time range.")
        reportCheckpoint("diagnostics-range")
        let estimate = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "About [1-9][0-9]* KB")).firstMatch
        XCTAssertTrue(estimate.waitForExistence(timeout: 10), "Show the nonempty redacted journal estimate.")
        reportCheckpoint("diagnostics-size")
        _ = try observe("record")
        screenshot("diagnostics-recording")
        tapModelControl(consent, "explicitly share a redacted diagnostic journal")
        let shared = try observe("share", timeout: 75)
        XCTAssertEqual(shared["digest"]?.count, 64)
        wait(consent, "exists == false")
        screenshot("diagnostics-shared")
        try checkPhoneShortcut(title: title) { phase in _ = try observe(phase) }
        returnToPairedHome(from: title)
        try checkPhoneGroupFavorite { phase in _ = try observe(phase) }
        try checkPhoneWorkerChoices { phase in _ = try observe(phase) }
        try checkPhoneProjectBranches { phase in _ = try observe(phase) }
        try checkTaskCheckoutFiles { phase in _ = try observe(phase) }
        try checkAutomationComputers { phase in try observe(phase) }
        let invitations = try observe("invitations")
        let selected = "Revoke invitation " + (try XCTUnwrap(invitations["selected"]))
        let retained = "Revoke invitation " + (try XCTUnwrap(invitations["retained"]))
        XCTAssertNotEqual(selected, retained)
        press("Open menu")
        press("Settings")
        func reveal(_ label: String) -> XCUIElement {
            let button = app.buttons[label].firstMatch
            for _ in 0..<7 where !button.exists || !button.isHittable { app.swipeUp() }
            wait(button, "exists == true AND hittable == true")
            return button
        }
        tapModelControl(reveal("Account sharing"), "Account sharing")
        let account = app.buttons["Original phone account"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 25))
        tapModelControl(reveal("Original phone account"), "the original account")
        let revoke = reveal(selected)
        let remaining = app.buttons[retained].firstMatch
        let bounds = app.windows.firstMatch.frame
        func visibleAction(_ action: XCUIElement) -> Bool {
            action.exists && action.isEnabled && action.isHittable && !action.frame.isEmpty && bounds.contains(action.frame)
        }
        // The account's last two rows can exist in the scroll view without
        // both being on screen. Require both controls on the original frame.
        for _ in 0..<3 where !visibleAction(revoke) || !visibleAction(remaining) { app.swipeUp() }
        XCTAssertTrue(visibleAction(revoke) && visibleAction(remaining), "Both original invitations must be visible and enabled together.")
        XCTAssertFalse(revoke.frame.intersects(remaining.frame))
        screenshot("account-invitations")
        tapModelControl(revoke, "the selected invitation")
        let confirm = app.buttons["Confirm"].firstMatch
        for _ in 0..<4 where !confirm.isHittable { app.swipeDown() }
        tapModelControl(confirm, "Confirm")
        _ = try observe("withdrawn")
        wait(revoke, "exists == false")
        let confirmation = app.staticTexts["Change confirmed."].firstMatch
        XCTAssertTrue(confirmation.waitForExistence(timeout: 15), "The phone must confirm the original account change.")
        _ = reveal(retained)
        wait(remaining, "exists == true AND enabled == true AND hittable == true")
        XCTAssertTrue(visibleAction(remaining) && confirmation.isHittable)
        XCTAssertFalse(revoke.exists)
        screenshot("account-withdrawn")

        let memberLabel = try XCTUnwrap(try observe("member-note", timeout: 120)["memberLabel"])
        let refresh = app.buttons["Refresh"].firstMatch
        for _ in 0..<4 where !refresh.isHittable { app.swipeDown() }
        tapModelControl(refresh, "original account refresh")
        let remove = app.buttons["Remove Team A"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 25))
        _ = reveal("Remove Team A")
        let member = app.staticTexts[memberLabel].firstMatch
        XCTAssertTrue(member.exists && member.isHittable && bounds.contains(member.frame))
        XCTAssertTrue(visibleAction(remove) && visibleAction(app.buttons["Pause Team A"].firstMatch))
        screenshot("account-member-note")
    }

    private func openPairedPiProject() {
        tapPresentedButton(app.buttons.matching(NSPredicate(format: "label == %@ OR label == %@", "New task", "New")).firstMatch)
        let project = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Project Real Pi E2E workspace")).firstMatch
        wait(project, "exists == true AND enabled == true")
        if !project.isSelected { tapPresentedButton(project) }
        wait(project, "selected == true")
    }

    private func checkPhoneGroupFavorite(observe: (String) throws -> Void) throws {
        try observe("favorite-prepare")
        openPairedPiProject()
        func reveal(_ label: String) -> XCUIElement {
            let button = app.buttons[label].firstMatch
            wait(button, "exists == true AND enabled == true", timeout: 20)
            for _ in 0..<4 where !button.isHittable || !app.frame.contains(button.frame) {
                if button.frame.midY < app.frame.midY { app.swipeDown() } else { app.swipeUp() }
            }
            waitForStableLayout(button, requireButton: true)
            return button
        }
        tapPresentedButton(reveal("Model group · Use a specific model"))
        func inspect(_ saved: Bool) {
            let label = (saved ? "Remove favorite" : "Add favorite") + " · Phone review"
            let star = reveal(label)
            XCTAssertEqual(star.isSelected, saved)
            XCTAssertFalse(app.buttons["Phone review"].firstMatch.isSelected)
            XCTAssertTrue(app.buttons["Use a specific model"].firstMatch.isSelected)
        }
        func choose(_ label: String) {
            reveal("Phone review").press(forDuration: 0.8)
            let alert = app.alerts["Phone review"].firstMatch
            wait(alert, "exists == true")
            if label == "Cancel" {
                XCTAssertTrue(alert.buttons["Add favorite"].firstMatch.exists)
                screenshot("group-favorite-menu")
            }
            tapModelControl(alert.buttons[label].firstMatch, label)
            wait(alert, "exists == false")
        }
        inspect(false)
        choose("Cancel")
        inspect(false)
        try observe("favorite-cancelled")
        choose("Add favorite")
        inspect(true)
        try observe("favorite-saved")
        screenshot("group-favorite-saved")
        tapPresentedButton(reveal("Model"))
        tapPresentedButton(reveal("Show models: Favorites"))
        wait(app.buttons["Show models: Favorites"].firstMatch, "exists == true AND selected == true")
        let group = reveal("Phone review")
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "Phone review")).count, 1)
        XCTAssertFalse(group.isSelected)
        XCTAssertTrue(reveal("Remove favorite · Phone review").isSelected)
        XCTAssertFalse(app.buttons["Use a specific model"].firstMatch.exists)
        screenshot("group-favorite-filter")
        tapPresentedButton(reveal("Model"))
        tapPresentedButton(reveal("Model group · Use a specific model"))
        inspect(true)
        choose("Remove favorite")
        inspect(false)
        screenshot("group-favorite-removed")
        let back = app.buttons["Back to Tasks"].firstMatch
        for _ in 0..<4 where !back.isHittable || !app.frame.contains(back.frame) { app.swipeDown() }
        tapPresentedButton(back)
        wait(app.buttons["Open menu"].firstMatch, "exists == true AND hittable == true")
        try observe("favorite-removed")
    }

    private func checkPhoneProjectBranches(observe: (String) throws -> Void) throws {
        try observe("branch-prepare")
        openPairedPiProject()
        func reveal(_ label: String, checked: Bool? = nil) -> XCUIElement {
            let controls = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label))
            let control = controls.firstMatch
            var condition = "exists == true AND enabled == true"
            if let checked = checked {
                condition += checked ? " AND value == 'checkbox, checked'" : " AND value == 'checkbox, unchecked'"
            }
            wait(control, condition, timeout: 25)
            XCTAssertEqual(controls.count, 1)
            for _ in 0..<6 where !control.isHittable || !app.frame.contains(control.frame) {
                if control.frame.midY < app.frame.midY { app.swipeDown() } else { app.swipeUp() }
            }
            waitForStableLayout(control, requireButton: true)
            return control
        }
        func captureReading(_ label: String, _ name: String, _ terms: [String]) throws {
            let matches = app.staticTexts.matching(NSPredicate(format: "label == %@", label))
            let text = matches.firstMatch
            wait(text, "exists == true", timeout: 25)
            XCTAssertEqual(matches.count, 1)
            let viewport = app.frame.insetBy(dx: 0, dy: app.frame.height * 0.12)
            for _ in 0..<6 where !viewport.contains(text.frame) {
                let offset = viewport.midY - text.frame.midY
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: offset > 0 ? 0.32 : 0.68))
                let distance = max(-0.4 * app.frame.height, min(0.4 * app.frame.height, offset))
                start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: distance)),
                            withVelocity: .slow, thenHoldForDuration: 0.2)
            }
            waitForStableLayout(text)
            try captureWallpaperFrame(name, checkReading: true, terms: terms)
        }
        tapPresentedButton(reveal("Switch project branch · main"))
        tapPresentedButton(reveal("mobile-topic"))
        let undo = reveal("Undo switch")
        screenshot("branch-switched")
        try observe("branch-switched")
        tapPresentedButton(undo)
        _ = reveal("Switch project branch · main")
        screenshot("branch-restored")
        try observe("branch-restored")
        let root = "Project Real Pi E2E workspace", child = "Project Phone child project"
        func chooseProject(_ name: String) {
            let item = reveal(name)
            XCTAssertFalse(item.isSelected)
            tapPresentedButton(item)
            wait(item, "selected == true")
        }
        func checkChoice(_ phase: String, onDemand: Bool) throws {
            _ = reveal("Isolated Worktree", checked: true)
            _ = reveal("Check out immediately", checked: !onDemand)
            _ = reveal("Check out on demand", checked: onDemand)
            screenshot(phase)
            try observe(phase)
        }
        chooseProject(child)
        try checkChoice("branch-child-default", onDemand: false)
        chooseProject(root)
        try checkChoice("branch-root-default", onDemand: true)
        tapPresentedButton(reveal("Check out immediately", checked: false))
        _ = reveal("Check out immediately", checked: true)
        chooseProject(child)
        try checkChoice("branch-child-override", onDemand: false)
        tapPresentedButton(reveal("Isolated Worktree", checked: true))
        _ = reveal("Isolated Worktree", checked: false)
        chooseProject(root)
        _ = reveal("Switch project branch · main")
        tapPresentedButton(reveal("Isolated Worktree", checked: false))
        _ = reveal("Check out on demand", checked: true)
        try captureReading("Start from a fixed commit. The task can request a working directory when it needs one.",
                           "branch-on-demand", ["WORKING", "DIRECTORY"])
        tapPresentedButton(reveal("Check out immediately", checked: false))
        _ = reveal("Check out immediately", checked: true)
        tapPresentedButton(reveal("mobile-topic", checked: false))
        _ = reveal("mobile-topic", checked: true)
        screenshot("branch-source")
        try observe("branch-source")
        wait(app.staticTexts["Ahead 0 · Behind 1 · Changed files 0"].firstMatch, "exists == true", timeout: 25)
        tapPresentedButton(reveal("Sync branch"))
        wait(app.staticTexts["Commits synced · 1"].firstMatch, "exists == true", timeout: 45)
        wait(app.staticTexts["Ahead 0 · Behind 0 · Changed files 0"].firstMatch, "exists == true")
        _ = reveal("Sync branch")
        try captureReading("Ahead 0 · Behind 0 · Changed files 0", "branch-synced", ["CHANGED", "FILES"])
        try observe("branch-synced")
        tapPresentedButton(reveal("Default source", checked: false))
        _ = reveal("Default source", checked: true)
        tapPresentedButton(reveal("Isolated Worktree", checked: true))
        _ = reveal("Isolated Worktree", checked: false)
        try observe("branch-reset")
        tapPresentedButton(reveal("Back to Tasks"))
        wait(app.buttons["Open menu"].firstMatch, "exists == true AND hittable == true")
    }

    private func checkTaskCheckoutFiles(observe: (String) throws -> Void) throws {
        let title = "Checkout files"
        try observe("checkout-prepare")
        let task = app.buttons["Open task " + title].firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 45), "The paired Home must show the isolated Files task.")
        tapPresentedButton(task)
        let header = app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch
        wait(header, "exists == true AND label == 'Checkout files'")
        tapPresentedButton(app.buttons["Files"].firstMatch)
        let checkout = app.buttons["Preview file checkout-only.txt"].firstMatch
        XCTAssertTrue(checkout.waitForExistence(timeout: 25), "The selected Files tree must contain the checkout-only file.")
        let notes = app.buttons["Preview file notes.txt"].firstMatch
        wait(notes, "exists == true AND hittable == true")
        XCTAssertFalse(app.buttons["Preview file main-only.txt"].firstMatch.exists)
        screenshot("checkout-tree")
        tapPresentedButton(notes)
        let content = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR value == %@", "Orchid checkout", "Orchid checkout")).firstMatch
        XCTAssertTrue(content.waitForExistence(timeout: 25), "Files must read notes.txt from the task checkout.")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR value == %@", "Project copy", "Project copy")).firstMatch.exists)
        waitForStableLayout(content)
        screenshot("checkout-notes")
        tapPresentedButton(app.buttons["Back to Files"].firstMatch)
        tapPresentedButton(app.buttons["Back to Task"].firstMatch)
        returnToPairedHome(from: title)
        try observe("checkout-read")
    }


    private func checkAutomationComputers(observe: (String) throws -> [String: String]) throws {
        let computers = try observe("automation-prepare")
        let original = try XCTUnwrap(computers["original"])
        let paired = try XCTUnwrap(computers["paired"])
        XCTAssertNotEqual(original, paired)
        let menu = app.buttons["Open menu"].firstMatch
        let draft = app.buttons["New"].firstMatch
        let name = app.textFields["Automation name"].firstMatch
        func choice(_ label: String, selected: Bool) -> XCUIElement {
            let controls = app.buttons.matching(NSPredicate(format: "label == %@", label))
            let control = controls.firstMatch
            wait(control, selected ? "exists == true AND selected == true AND enabled == true"
                                   : "exists == true AND selected == false AND enabled == true", timeout: 35)
            XCTAssertEqual(controls.count, 1)
            for _ in 0..<4 {
                if control.isHittable && app.frame.contains(control.frame) { break }
                if control.frame.midY < app.frame.midY { app.swipeDown() } else { app.swipeUp() }
            }
            waitForStableLayout(control, requireButton: true)
            return control
        }
        tapModelControl(menu, "the current computer menu")
        tapModelControl(app.buttons["Automations"].firstMatch, "Automations on the paired computer")
        tapModelControl(draft, "a draft on the second computer")
        tapModelControl(app.buttons["PR gatekeeper"].firstMatch, "the original template")
        _ = choice(paired, selected: true)
        _ = try observe("automation-paired")
        for (phase, label) in [("automation-original", original), ("automation-returned", paired)] {
            tapPresentedButton(choice(label, selected: false))
            _ = choice(label, selected: true)
            wait(name, "exists == true AND value == 'PR gatekeeper'")
            wait(app.staticTexts["Unsaved changes"].firstMatch, "exists == true")
            _ = try observe(phase)
            screenshot(phase)
        }
        let close = app.buttons["Close editor"].firstMatch
        for _ in 0..<4 {
            if close.isHittable { break }
            app.swipeDown()
        }
        tapPresentedButton(close)
        let alert = app.alerts["Discard Automation draft?"].firstMatch
        waitForStableLayout(alert)
        tapModelControl(alert.buttons["Discard"].firstMatch, "discard the transferred draft")
        wait(alert, "exists == false")
        waitForStableLayout(draft, requireButton: true)
        tapModelControl(app.buttons["Back"].firstMatch, "Home after the Automation round trip")
        waitForStableLayout(menu, requireButton: true)
        _ = try observe("automation-discarded")
    }

    private func checkPhoneWorkerChoices(observe: (String) throws -> Void) throws {
        openPairedPiProject()
        func button(_ label: String, above: Bool = false) -> XCUIElement {
            let control = app.buttons[label].firstMatch
            for _ in 0..<4 {
                if control.waitForExistence(timeout: 2), control.isHittable, app.frame.contains(control.frame) { break }
                if above { app.swipeDown() } else { app.swipeUp() }
            }
            waitForStableLayout(control, requireButton: true)
            return control
        }
        func requireChoice(_ label: String, _ value: String) {
            let picker = button(label)
            let matches = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: picker)
            XCTAssertEqual(XCTWaiter.wait(for: [matches], timeout: 10), .completed, "Expected \(label) to retain \(value)")
        }
        func choose(_ label: String, _ value: String) {
            tapPresentedButton(button(label))
            tapPresentedButton(app.buttons[value].firstMatch)
            requireChoice(label, value)
        }
        tapPresentedButton(button("Configure collaboration"))
        requireChoice("Role", "Developer")
        choose("Role", "Reviewer")
        choose("Model group", "Phone review")
        requireChoice("Permissions", "Follow default · Ask before actions")
        choose("Permissions", "Ask before actions")
        tapPresentedButton(button("Confirm"))
        let role = app.buttons["Role"].firstMatch
        wait(role, "exists == false")
        func inspect(_ phase: String, _ expectedRole: String) throws {
            requireChoice("Role", expectedRole)
            requireChoice("Model group", "Phone review")
            requireChoice("Permissions", "Ask before actions")
            screenshot(phase)
            try observe(phase)
            tapPresentedButton(button("Close", above: true))
            wait(role, "exists == false")
        }
        tapPresentedButton(button("Collaboration configured"))
        try inspect("worker-configured", "Reviewer")
        tapPresentedButton(button("Remove configuration"))
        tapPresentedButton(button("Configure collaboration"))
        try inspect("worker-remembered", "Developer")
        tapPresentedButton(button("Back to Tasks", above: true))
        wait(app.buttons["Open menu"].firstMatch, "exists == true AND hittable == true")
    }

    private func waitForPairedDraftClear(_ phase: String, file: StaticString = #filePath, line: UInt = #line) {
        let owner = app.windows.containing(.button, identifier: "task.header.back").element
        let placeholders = ["", "Task message", "Message Joko…", "Type a message or hold to talk"]
        let references = ["Task link Original draft task", "Project link Original draft project", "Workspace path docs"]
        var status = "no original task window"
        let cleared = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            // A missing WebKit field also has no value. Verify ownership, the field
            // and removal of the three references in the same accessibility tree.
            guard let window = try? owner.snapshot() else { status = "no original task window"; return false }
            var original = false, editors: [XCUIElementSnapshot] = [], chips = 0
            func inspect(_ node: XCUIElementSnapshot, web: Bool) {
                if node.identifier == "task.header.title" && node.label == "Original workspace PDF task" { original = true }
                let inEditor = web || node.elementType == .webView
                if inEditor && node.label == "Task message" && (node.elementType == .textView || node.elementType == .textField) {
                    editors.append(node)
                }
                if inEditor && node.elementType == .button && references.contains(node.label) { chips += 1 }
                for child in node.children { inspect(child, web: inEditor) }
            }
            inspect(window, web: false)
            let value = editors.first?.value
            let empty = value == nil || (value as? String).map { placeholders.contains($0) } == true
            let enabled = editors.first?.isEnabled == true
            status = "original=\(original), editors=\(editors.count), enabled=\(enabled), empty=\(empty), references=\(chips)"
            return original && editors.count == 1 && enabled && empty && chips == 0
        }, object: nil)
        let result = XCTWaiter.wait(for: [cleared], timeout: 20)
        XCTAssertEqual(result, .completed, "Paired draft clear \(phase) failed (\(status)).", file: file, line: line)
    }

    private func checkPairedDraftRevisions(_ composer: XCUIElement, title: XCUIElement) throws {
        for (phase, text) in [("first", "First paired revision"), ("second", "Second paired revision")] {
            let receipt = try XCTUnwrap(pdfFixtureInput("ci-paired-draft/\(phase)", method: "POST"))
            XCTAssertEqual(receipt["verified"], "true")
            XCTAssertEqual(receipt["text"], text)
            wait(composer, "value == '\(text)'", timeout: 20)
            XCTAssertTrue(title.exists, "Both revisions must appear on the original task.")
            screenshot("13-paired-draft-\(phase)")
        }
        let routes = try XCTUnwrap(pdfFixtureInput("ci-paired-draft/routes", method: "POST"))
        XCTAssertEqual(routes["verified"], "true")
        for label in ["Task link Original draft task", "Project link Original draft project", "Workspace path docs"] {
            let chip = app.webViews.buttons[label].firstMatch
            XCTAssertTrue(chip.waitForExistence(timeout: 20), "The paired composer must render \(label).")
        }
        if !app.keyboards.firstMatch.exists {
            composer.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.9)).tap()
        }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        composer.typeText("Verified native draft")
        screenshot("13-paired-draft-routes")
        let clear = try XCTUnwrap(pdfFixtureInput("ci-paired-draft/clear", method: "POST"))
        XCTAssertEqual(clear["verified"], "true", "The real node must read back all three references after the iOS edit.")
        waitForPairedDraftClear("references")
        screenshot("13-paired-draft-cleared")
        try focusTaskEditor(title: "Original workspace PDF task", checkpoint: "draft")
        composer.typeText("Quartz")
        wait(composer, "value == 'Quartz'")
        let reply = try XCTUnwrap(pdfFixtureInput("ci-paired-draft/reply"))
        XCTAssertEqual(reply["verified"], "true", "The real node must read back the iOS draft from this task without a Run.")

        // Leave with an active keyboard. Do not dismiss it or focus a second
        // control before the native Back action saves this exact revision.
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.exists, "The original draft must still be in text editing before Back.")
        returnToPairedHome(from: "Original workspace PDF task")
        wait(keyboard, "exists == false")
        let task = app.buttons.matching(identifier: "Open task Original workspace PDF task").element
        wait(task, "exists == true AND enabled == true AND hittable == true")
        screenshot("13-paired-draft-home")
        tapModelControl(task, "the original task with a saved draft")
        let restored = taskMessageEditors.firstMatch
        waitForTaskRead("Original workspace PDF task", composer: restored, timeout: 25)
        wait(restored, "value == 'Quartz'", timeout: 20)
        XCTAssertFalse(keyboard.exists, "Restoring a nonempty draft must not open the keyboard.")
        screenshot("13-paired-draft-restored")
        try focusTaskEditor(title: "Original workspace PDF task", checkpoint: "restored-draft", requireClosedKeyboard: true)
        XCTAssertEqual(restored.value as? String, "Quartz")
        screenshot("13-paired-draft-first-tap")
    }

    private func checkPhoneShortcut(title: String, observe: (String) throws -> Void) throws {
        func taskButton(_ label: String) -> XCUIElement {
            let control = app.buttons[label].firstMatch
            waitForStableLayout(control, requireButton: true, timeout: 25)
            return control
        }
        func press(_ label: String) { taskButton(label).tap() }
        let shortcut = "Open lantern · Play"
        let loading = app.staticTexts["Opening plugin preview…"].firstMatch
        waitForTaskRead(title, timeout: 25)
        // The shared recording publishes a new button beside the screen.
        // Resolve the screen after both controls have entered the task header.
        _ = taskButton(shortcut)
        press("Virtual phone")
        _ = taskButton("Control screen")
        XCTAssertFalse(app.buttons["Stop controlling"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Home"].firstMatch.exists)
        XCTAssertFalse(app.textFields["Type on screen"].firstMatch.exists)
        try observe("screen-occupied")
        expectScreenColor(219, 114, 48)
        screenshot("plugin-screen-preview")
        press("Control screen")
        _ = taskButton("Stop controlling")
        expectScreenColor(219, 114, 48)
        press("Home")
        expectScreenColor(36, 93, 173)
        screenshot("plugin-screen-controlled")
        press("Done")
        wait(app.buttons["Stop controlling"].firstMatch, "exists == false")
        waitForTaskRead(title, timeout: 25)
        try observe("screen-released")

        let entry = taskButton(shortcut)
        try observe("shortcut-ready")
        entry.tap()
        let game = app.staticTexts["Glow 1"].firstMatch
        XCTAssertTrue(game.waitForExistence(timeout: 25))
        XCTAssertTrue(app.staticTexts["Tap the lantern to change its colour."].firstMatch.waitForExistence(timeout: 15))
        wait(loading, "exists == false", timeout: 25)
        screenshot("shortcut-guide")
        press("Start")
        let blue = app.webViews.buttons["Blue lantern"].firstMatch
        waitForStableLayout(blue, requireButton: true, timeout: 25)
        screenshot("shortcut-blue")
        blue.tap()
        let gold = app.webViews.buttons["Gold lantern"].firstMatch
        waitForStableLayout(gold, requireButton: true, timeout: 25)
        XCTAssertFalse(blue.exists)
        screenshot("shortcut-gold")
        press("Minimize")
        waitForTaskRead(title, timeout: 25)
        let reopen = taskButton(shortcut)
        XCTAssertFalse(app.buttons["Minimize"].firstMatch.exists)
        _ = taskButton("Resume Play")
        _ = taskButton("End preview")
        screenshot("shortcut-minimized")
        reopen.tap()
        _ = taskButton("Guide")
        wait(loading, "exists == false", timeout: 25)
        waitForStableLayout(gold, requireButton: true, timeout: 25)
        XCTAssertTrue(game.exists, "Restoring the same game must not invoke its card action again.")
        press("Minimize")
        waitForTaskRead(title, timeout: 25)
        press("Resume Play")
        _ = taskButton("Guide")
        wait(loading, "exists == false", timeout: 25)
        waitForStableLayout(gold, requireButton: true, timeout: 25)
        XCTAssertFalse(app.buttons["Resume Play"].firstMatch.exists)
        XCTAssertTrue(game.exists, "The minimized row must preserve the original click.")
        XCTAssertFalse(blue.exists)
        screenshot("shortcut-restored")
        press("Guide")
        press("Resume")
        waitForStableLayout(gold, requireButton: true, timeout: 25)
        press("Close")
        wait(app.buttons["Minimize"].firstMatch, "exists == false")
        waitForTaskRead(title, timeout: 25)
        _ = taskButton(shortcut)
        try observe("shortcut-closed")
    }

    private func tapModelControl(_ element: XCUIElement, _ name: String,
                                 file: StaticString = #filePath, line: UInt = #line) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == true AND enabled == true"), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 15), .completed,
                       "The paired task flow could not reach \(name).", file: file, line: line)
        element.tap()
    }

    private func inspectModelFavorites() -> XCUIElement {
        let vision = app.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", #"Show models: .*\bVision\b.*"#)).firstMatch
        let test = app.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", #"Show models: .*\bTest\b.*"#)).firstMatch
        let multimodal = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Test Multimodal")).firstMatch
        tapModelControl(vision, "the Vision provider filter")
        XCTAssertTrue(multimodal.waitForExistence(timeout: 10), "The other provider must have its own visible model.")
        tapModelControl(test, "the Test provider filter")
        wait(test, "selected == true")
        let base = app.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES[c] %@", "Test Text.*Saved favorite.*Effort Off.*")).firstMatch
        let fast = app.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES[c] %@", "Test Text.*Saved favorite.*Effort Medium.*Fast.*")).firstMatch
        XCTAssertTrue(base.waitForExistence(timeout: 10), "The selected provider must expose the saved standard-speed favorite.")
        XCTAssertTrue(fast.waitForExistence(timeout: 10), "It must also expose the favorite's medium effort and fast mode.")
        XCTAssertFalse(multimodal.exists, "The selected provider must exclude the other provider's model.")
        return fast
    }

    private func requireModelPickerReceipt(_ phase: String) throws {
        let observed = try XCTUnwrap(pdfFixtureInput("ci-model-picker/\(phase)"))
        XCTAssertEqual(observed["modelMatches"], "true", "The original task's model settings must match \(phase).")
        XCTAssertEqual(observed["onlyOriginalTask"], "true", "The picker must not create another task.")
        XCTAssertEqual(observed["singleRun"], "true", "The picker must not send the pending draft or start another run.")
    }

    // A keyboard or a retiring sheet can own the first window. Match the title
    // and Back action inside the same task window on every observation.
    private func taskHeaderBackButton(for title: String) -> (button: XCUIElement, frame: CGRect)? {
        let windows = app.windows.containing(.button, identifier: "task.header.back")
        guard windows.count == 1 else { return nil }
        let owner = windows.firstMatch
        let titles = owner.descendants(matching: .any).matching(identifier: "task.header.title")
        let buttons = owner.buttons.matching(identifier: "task.header.back")
        guard titles.count == 1, buttons.count == 1,
              let bounds = try? owner.snapshot().frame, !bounds.isEmpty,
              let header = try? titles.firstMatch.snapshot(), header.label == title,
              !header.frame.isEmpty, bounds.contains(header.frame) else { return nil }
        let button = buttons.firstMatch
        guard let back = try? button.snapshot(), back.label == "Back to Tasks",
              !back.frame.isEmpty, bounds.contains(back.frame), back.frame.midX < header.frame.minX,
              back.frame.minY <= header.frame.midY, back.frame.maxY >= header.frame.midY,
              button.isEnabled else { return nil }
        return (button, back.frame)
    }

    private func returnToPairedHome(from title: String) {
        let header = app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch
        let back = app.buttons.matching(identifier: "task.header.back")
        // Applying runtime settings can invalidate both header reads. Recover
        // only through a visible native read action, never by reapplying settings.
        let retryIDs = ["task.header-role.retry", "task.partner-read.retry"]
        var attempted = Set<String>()
        func recovery(_ ids: [String]) -> XCUIElement? {
            guard header.exists, header.label == "Loading…" else { return nil }
            for id in ids {
                let buttons = app.buttons.matching(identifier: id)
                guard buttons.count == 1 else { continue }
                let button = buttons.firstMatch
                if button.exists && button.isEnabled && button.isHittable { return button }
            }
            return nil
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 30
        var confirmed: CGRect?
        while ProcessInfo.processInfo.systemUptime < deadline {
            let pending = retryIDs.filter { !attempted.contains($0) }
            let ready = NSPredicate { _, _ in
                self.taskHeaderBackButton(for: title) != nil || recovery(pending) != nil
            }
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0, XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: ready, object: nil)],
                                                timeout: remaining) == .completed else { break }
            if let match = taskHeaderBackButton(for: title) { confirmed = match.frame; break }
            guard let button = recovery(pending), pending.contains(button.identifier) else { continue }
            let id = button.identifier
            guard let fresh = recovery([id]) else { continue }
            attempted.insert(id)
            fresh.tap()
        }
        guard let frame = confirmed else {
            let matched = header.exists && header.label == title
            let loading = header.exists && header.label == "Loading…"
            let candidates = back.allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            XCTFail("The original task must own one visible Back button. titleMatched=\(matched), loading=\(loading), attemptedReads=\(attempted.sorted()), task buttons=\(candidates).")
            return
        }
        // A visible SwiftUI header can still be covered by a retiring sheet or
        // a timeline gesture. Require its own hit target before a single tap.
        dismissDevelopmentNotice(overlapping: frame, beforeConnectionInput: false)
        // A task read can replace the header while the keyboard or sheet is
        // leaving. Re-query the title and its uniquely aligned button on both
        // observations. An index from the previous hierarchy can be stale.
        let settleUntil = ProcessInfo.processInfo.systemUptime + 10
        var previous: CGRect?
        var verified: XCUIElement?
        var hittable = false
        var frameMatched = false
        repeat {
            hittable = false
            frameMatched = false
            if let hit = taskHeaderBackButton(for: title), hit.button.exists {
                frameMatched = hit.frame == hit.button.frame
                hittable = hit.button.isEnabled && hit.button.isHittable
                if frameMatched && hittable && previous == hit.frame {
                    verified = hit.button
                    break
                }
                previous = frameMatched && hittable ? hit.frame : nil
            } else {
                previous = nil
            }
            Thread.sleep(forTimeInterval: 0.2)
        } while ProcessInfo.processInfo.systemUptime < settleUntil
        guard let hit = verified else {
            let matched = header.exists && header.label == title
            XCTFail("The original task must still own its active Back button. titleMatched=\(matched), candidates=\(back.count), frameMatched=\(frameMatched), hittable=\(hittable).")
            return
        }
        // Tap the verified native button once, as for the other header actions.
        // Let XCTest resolve its activation point after the last layout pass.
        hit.tap()
        let menu = app.buttons["Open menu"].firstMatch
        let restored = NSPredicate { _, _ in
            !header.exists && back.count == 0 && menu.exists && menu.isEnabled && menu.isHittable
        }
        if XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: restored, object: nil)], timeout: 30) != .completed {
            let menuExists = menu.exists
            let stillActive = taskHeaderBackButton(for: title)
            let sameTitle = header.exists && header.label == title
            let loading = header.exists && header.label == "Loading…"
            let stillHittable = stillActive?.button.isHittable == true
            let backEnabled = back.count == 1 && back.firstMatch.isEnabled
            XCTFail("Back from \(title) must close the original task and restore the paired Home. headerExists=\(header.exists), backCount=\(back.count), sameTitle=\(sameTitle), loading=\(loading), sameFrame=\(stillActive?.frame == previous), backEnabled=\(backEnabled), backHittable=\(stillHittable), menuExists=\(menuExists), menuEnabled=\(menuExists && menu.isEnabled), menuHittable=\(menuExists && menu.isHittable).")
        }
    }

    private func checkPairedModelFavorites() throws {
        tapPresentedButton(app.buttons["Task actions"].firstMatch)
        let firstAction = app.buttons["Rename"].firstMatch
        func controlsRow() -> XCUIElement { app.buttons.matching(identifier: "Controls").firstMatch }
        func exposed(_ row: XCUIElement) -> Bool {
            row.exists && !row.frame.isEmpty && app.frame.contains(row.frame) && row.isHittable
        }
        if !exposed(controlsRow()) {
            wait(firstAction, "exists == true AND hittable == true", timeout: 15)
            waitForStableLayout(firstAction)
            // SwiftUI recycles the Rename cell as the Form scrolls. Remember its
            // viewport while the sheet is still at the top and query Controls
            // afresh after each short drag, without flinging past the row.
            let form = app.collectionViews.containing(.button, identifier: "Rename").firstMatch
            let screen = app.frame
            let visible = form.exists ? form.frame.intersection(screen)
                : screen.intersection(CGRect(x: screen.minX, y: firstAction.frame.minY, width: screen.width, height: screen.height))
            XCTAssertGreaterThan(visible.height, 100, "The original task actions must have a usable scroll area.")
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let upper = origin.withOffset(CGVector(dx: visible.midX - screen.minX, dy: visible.minY - screen.minY + 0.30 * visible.height))
            let lower = origin.withOffset(CGVector(dx: visible.midX - screen.minX, dy: visible.minY - screen.minY + 0.74 * visible.height))
            for _ in 0..<6 {
                let row = controlsRow()
                if exposed(row) { break }
                let above = row.exists && !row.frame.isEmpty && row.frame.midY < visible.midY
                let start = above ? upper : lower, end = above ? lower : upper
                start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
            }
        }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let row = controlsRow()
            return exposed(row) && row.isEnabled
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: 10) == .completed else {
            let row = controlsRow()
            XCTFail("The original task Controls row was not ready. exists=\(row.exists), frame=\(row.exists ? row.frame : .null), enabled=\(row.exists && row.isEnabled), hittable=\(row.exists && row.isHittable), rename=\(firstAction.exists)")
            return
        }
        tapPresentedButton(controlsRow())
        let fast = inspectModelFavorites()
        screenshot("14-task-model-favorites")
        tapModelControl(fast, "the medium-effort fast favorite")
        let apply = app.buttons["Apply model settings"].firstMatch
        wait(apply, "exists == true AND enabled == true")
        try requireModelPickerReceipt("staged")
        tapModelControl(apply, "Apply model settings")
        wait(app.buttons["Close task controls"].firstMatch, "exists == false", timeout: 20)
        try requireModelPickerReceipt("applied")

        returnToPairedHome(from: "Original workspace PDF task")
        // The paired Home retains the previous search across task visits.
        // Clear it explicitly before looking for unrelated imported and handoff tasks.
        if #available(iOS 26.0, *) {
            let search = app.textFields["home.search.input"].firstMatch
            wait(search, "exists == true AND value == 'workspace PDF'")
            tapModelControl(app.buttons["Clear search"].firstMatch, "Clear the original workspace query")
            wait(app.buttons["Clear search"].firstMatch, "exists == false")
        }
        let newTask = app.buttons.matching(NSPredicate(format: "label == %@ OR label == %@", "New task", "New")).firstMatch
        tapModelControl(newTask, "New task")
        let project = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Project Pi-like Fake target")).firstMatch
        tapModelControl(project, "the original project on the new-task form")
        wait(project, "exists == true AND selected == true", timeout: 15)
        // Selecting a project inserts its native-session controls above Model.
        // Finish that layout and expose the button before the single open tap.
        let picker = app.buttons["Model"].firstMatch
        let window = app.windows.firstMatch
        for _ in 0..<4 {
            if picker.exists && picker.isHittable && window.frame.contains(picker.frame) { break }
            app.swipeUp()
        }
        wait(picker, "exists == true AND enabled == true AND hittable == true", timeout: 15)
        picker.tap()
        _ = inspectModelFavorites()
        screenshot("15-new-task-model-favorites")
        try requireModelPickerReceipt("new-task")
    }

    private func requireExternalImportReceipt(_ phase: String) throws {
        let observed = try XCTUnwrap(pdfFixtureInput("ci-external-import/\(phase)", method: phase == "running" ? "POST" : "GET"))
        XCTAssertEqual(observed["verified"], "true", "The real paired node must confirm external import phase \(phase).")
    }

    private func checkPairedExternalImport() throws {
        tapModelControl(app.buttons["Model"].firstMatch, "the open new-task model picker")
        tapModelControl(app.buttons["Back to Tasks"].firstMatch, "Back to Tasks from the new-task form")
        tapModelControl(app.buttons["Open menu"].firstMatch, "Open menu")
        tapModelControl(app.buttons["Settings"].firstMatch, "Settings")
        let open = app.buttons["Import from other AI tools"].firstMatch
        for _ in 0..<6 where !open.exists || !open.isHittable { app.swipeUp() }
        wait(open, "exists == true AND hittable == true", timeout: 15)
        open.tap()

        let piTitle = "Pi project history checkpoint"
        let codexTitle = "Codex project history checkpoint"
        let pi = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND identifier BEGINSWITH 'mobile-session-import-row-'", piTitle)).firstMatch
        let codex = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND identifier BEGINSWITH 'mobile-session-import-row-'", codexTitle)).firstMatch
        tapModelControl(app.buttons["Pi (1)"].firstMatch, "the Pi source filter")
        tapModelControl(pi, "the original Pi history")
        XCTAssertFalse(codex.exists)
        tapModelControl(app.buttons["Codex (1)"].firstMatch, "the Codex source filter")
        tapModelControl(codex, "the original Codex history")
        XCTAssertFalse(pi.exists)
        tapModelControl(app.buttons["Import (2)"].firstMatch, "Import (2)")
        try requireExternalImportReceipt("staged")
        tapModelControl(app.buttons["Confirm import (2)"].firstMatch, "Confirm import (2)")
        XCTAssertTrue(app.staticTexts["Importing 2 tasks"].firstMatch.waitForExistence(timeout: 20))
        screenshot("16-cross-project-import-progress")
        try requireExternalImportReceipt("running")
        XCTAssertTrue(app.staticTexts["Imported 2 tasks"].firstMatch.waitForExistence(timeout: 20))
        let matchingResults = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label BEGINSWITH %@",
            "mobile-session-import-result-codex:", codexTitle + ","))
        let result = matchingResults.firstMatch
        try requireExternalImportReceipt("completed")
        let offline = app.descendants(matching: .any).matching(identifier: "mobile-session-import-offline").firstMatch
        let rescan = app.buttons["mobile-session-import-rescan"].firstMatch
        // The import receipt can arrive through the watcher during reconnection.
        // Wait for this sheet's connection before opening the original result.
        let canOpen = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            !offline.exists && rescan.exists && rescan.isEnabled && result.exists && result.isEnabled && result.isHittable
        }, object: nil)
        guard XCTWaiter.wait(for: [canOpen], timeout: 30) == .completed else {
            XCTFail("The original import result did not become available on its reconnected computer.")
            return
        }
        screenshot("17-cross-project-import-result")
        // Refresh can replace the result row while the screenshot is exported.
        // Resolve its native button again and activate that one result exactly once.
        waitForStableLayout(result, requireButton: true)
        guard matchingResults.count == 1, !offline.exists, rescan.exists, rescan.isEnabled else {
            XCTFail("The original Codex result or its paired connection changed before activation.")
            return
        }
        result.tap()
        reportCheckpoint("17-cross-project-result-tapped")
        let opened = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard !result.exists, let hit = self.taskHeaderBackButton(for: codexTitle) else { return false }
            return hit.button.isHittable
        }, object: nil)
        guard XCTWaiter.wait(for: [opened], timeout: 20) == .completed else {
            let state = offline.exists ? "disconnected" : !result.exists ? "left the receipt"
                : result.isEnabled ? "result still enabled" : "result busy"
            let headers = app.descendants(matching: .any).matching(identifier: "task.header.title")
            let exact = headers.matching(NSPredicate(format: "label == %@", codexTitle)).count
            let owners = app.windows.containing(.button, identifier: "task.header.back")
            let bounds = owners.allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            let frames = headers.allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            let back = app.buttons.matching(identifier: "task.header.back").allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            XCTFail("The selected import did not show the exact Codex task title (\(state), headers=\(headers.count), exact=\(exact), windows=\(bounds), titles=\(frames), back=\(back)).")
            return
        }
        reportCheckpoint("17-cross-project-header-visible")
        let owner = app.windows.containing(.button, identifier: "task.header.back").firstMatch
        let originalReply = owner.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@", "The original Codex reply describes the copper key.")).firstMatch
        XCTAssertTrue(originalReply.waitForExistence(timeout: 20), "The selected task must display the original Codex reply.")
        XCTAssertNotNil(taskHeaderBackButton(for: codexTitle), "The original task must still own the reply.")
        screenshot("17-cross-project-original-task-opened")
    }

    private func openPairedSettings() {
        tapModelControl(app.buttons["Open menu"].firstMatch, "Open menu")
        tapModelControl(app.buttons["Settings"].firstMatch, "Settings")
    }

    private func checkAppIconSelection() {
        openPairedSettings()
        let iconMenu = app.buttons.matching(identifier: "settings.appIcon.open").firstMatch
        for (key, title) in [("portrait", "Portrait"), ("default", "Default")] {
            tapModelControl(iconMenu, "the iOS app icon picker")
            let option = app.descendants(matching: .any).matching(identifier: "settings.appIcon.\(key)").firstMatch
            XCTAssertTrue(option.waitForExistence(timeout: 10))
            if key == "portrait" {
                for id in ["night", "compact", "default"] {
                    XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "settings.appIcon.\(id)").firstMatch.exists)
                }
                screenshot("ios-app-icon-choices")
            }
            waitForStableLayout(option, requireButton: true)
            tapModelControl(option, "the \(title) Home Screen icon")
            wait(option, "exists == false")
            // Depending on iOS, the icon-change acknowledgement belongs to
            // the app or SpringBoard. A settings error must still fail readback.
            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                if self.app.alerts["App icon"].firstMatch.exists { return true }
                for ui in [self.app!, springboard] {
                    let ok = ui.alerts.buttons["OK"].firstMatch
                    if ok.exists && ok.isHittable { ok.tap(); return false }
                }
                return iconMenu.exists && iconMenu.isEnabled && (iconMenu.value as? String) == title
            }, object: nil)
            let result = XCTWaiter.wait(for: [settled], timeout: 20)
            XCTAssertFalse(app.alerts["App icon"].firstMatch.exists,
                "Joko reported an icon change error for \(title), current value \(String(describing: iconMenu.value)).")
            XCTAssertEqual(result, .completed, "iOS did not apply \(title), current value \(String(describing: iconMenu.value)).")
            tapModelControl(app.buttons["Back to Joko"].firstMatch, "Back to Joko after changing the icon")
            openPairedSettings()
            wait(iconMenu, "exists == true AND value == '\(title)'")
            screenshot("ios-app-icon-\(key)")
        }
        tapModelControl(app.buttons["Back to Joko"].firstMatch, "Back to the paired Home after checking Default")
    }

    private func checkImportedWallpaper() throws {
        let photoImport = try XCTUnwrap(pdfFixtureInput("ci-wallpaper-photo", method: "POST", timeout: 165))
        XCTAssertEqual(photoImport["result"], "passed", "The original photo must reach the owned Simulator library.")
        let task = app.buttons["Open task Original workspace PDF task"].firstMatch
        returnToPairedHome(from: "Original mobile handoff task")
        tapModelControl(task, "the already paired workspace task")
        let composer = taskMessageEditors.firstMatch
        waitForTaskRead("Original workspace PDF task", composer: composer, timeout: 25)
        wait(composer, "value == 'Quartz'", timeout: 20)
        let reset = try XCTUnwrap(pdfFixtureInput("ci-paired-draft/clear-reply", method: "POST"))
        XCTAssertEqual(reset["verified"], "true", "The paired node must clear only the original Quartz reply without starting a Run.")
        waitForPairedDraftClear("reply")
        screenshot("13-paired-draft-reply-cleared")
        try focusTaskEditor(title: "Original workspace PDF task", checkpoint: "wallpaper")
        composer.typeText("Show the wallpaper reading sample")
        wait(composer, "value == 'Show the wallpaper reading sample'")
        tapModelControl(app.buttons["Send"].firstMatch, "Send the wallpaper reading sample")
        reportCheckpoint("wallpaper-sent")
        let reply = try XCTUnwrap(pdfFixtureInput("ci-wallpaper-sample", method: "POST", timeout: 60))
        XCTAssertEqual(reply["verified"], "true", "The original phone must send the sample exactly once and receive a completed turn.")
        reportCheckpoint("wallpaper-reply")
        // Selectable code can be exposed by UIKit as a text view whose exact
        // contents live in its accessibility value.
        let code = app.descendants(matching: .any).matching(NSPredicate(
            format: "label MATCHES %@ OR value MATCHES %@", "\\s*CEDAR\\s*", "\\s*CEDAR\\s*")).firstMatch
        positionWallpaperSample(code, centerForReading: false)
        reportCheckpoint("wallpaper-code-visible")
        returnToPairedHome(from: "Original workspace PDF task")

        openPairedSettings()
        func scene(_ key: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: "settings.wallpaper.\(key)").firstMatch
        }
        let ember = scene("ember")
        for _ in 0..<4 {
            if ember.exists && !ember.frame.isEmpty && app.frame.contains(ember.frame) && ember.isHittable { break }
            app.swipeUp()
        }
        for key in ["ember", "aurora", "tide", "eclipse", "prism"] {
            wait(scene(key), "exists == true")
        }
        tapModelControl(ember, "the offline Ember scene")
        wait(scene("mode.static"), "exists == true AND enabled == false")
        wait(scene("mode.dynamic"), "exists == true AND enabled == true")
        screenshot("ios-builtin-still")
        tapModelControl(scene("mode.dynamic"), "animating Ember")
        wait(scene("mode.dynamic"), "exists == true AND enabled == false")
        wait(scene("mode.static"), "exists == true AND enabled == true")
        Thread.sleep(forTimeInterval: 1)
        screenshot("ios-builtin-motion-start")
        Thread.sleep(forTimeInterval: 5)
        screenshot("ios-builtin-motion-later")
        tapModelControl(scene("mode.static"), "a still version of Ember")
        wait(scene("mode.static"), "exists == true AND enabled == false")
        wait(scene("mode.dynamic"), "exists == true AND enabled == true")
        screenshot("ios-builtin-scenes")
        tapModelControl(scene("mode.off"), "turning off a built-in scene")
        wait(scene("mode.off"), "exists == true AND enabled == false")
        let choosePhoto = app.buttons["Choose photo or video"].firstMatch
        for _ in 0..<4 where !choosePhoto.isHittable { app.swipeUp() }
        tapModelControl(choosePhoto, "the system photo library picker")
        reportCheckpoint("wallpaper-picker-requested")
        try selectFixturePhoto()

        // The native picker owns a separate accessibility tree. Resolve the
        // control in Settings again on each observation after Photos returns.
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        func removePhoto() -> XCUIElement {
            app.buttons.matching(identifier: "settings.wallpaper.remove").firstMatch
        }
        let imported = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let remove = removePhoto()
            return self.app.state == .runningForeground && remove.exists && remove.label == "Remove"
                && remove.isEnabled && !self.app.descendants(matching: .any).matching(identifier: "settings.wallpaper.saving").firstMatch.exists
        }, object: nil)
        if XCTWaiter.wait(for: [imported], timeout: 30) != .completed {
            let remove = removePhoto()
            let saving = app.descendants(matching: .any).matching(identifier: "settings.wallpaper.saving").firstMatch.exists
            XCTFail("Wallpaper import did not settle. foreground=\(app.state == .runningForeground), remove=\(remove.exists), enabled=\(remove.exists && remove.isEnabled), labelMatched=\(remove.exists && remove.label == "Remove"), saving=\(saving).")
            return
        }
        reportCheckpoint("wallpaper-photo-selected")
        let visibility = app.descendants(matching: .any).matching(identifier: "settings.wallpaper.visibility").firstMatch
        wait(visibility, "exists == true AND enabled == true", timeout: 20)
        for (theme, value, suffix) in [("light", 12, "12"), ("light", 90, "90"), ("light", 0, "0"),
                                       ("light", 90, "restored"), ("dark", 12, "12"), ("dark", 0, "0"), ("dark", 90, "90")] {
            let appearance = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "\(theme.capitalized) appearance")).firstMatch
            for _ in 0..<4 where !appearance.isHittable { app.swipeDown() }
            tapModelControl(appearance, "\(theme) appearance")
            for _ in 0..<4 where !visibility.isHittable { app.swipeUp() }
            wait(visibility, "exists == true AND hittable == true AND enabled == true")
            let width = visibility.frame.width
            XCTAssertGreaterThan(width, 20)
            let x = (10 + (width - 20) * CGFloat(value) / 100) / width
            visibility.coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.5)).tap()
            let committed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "\(value)%"), object: visibility)
            XCTAssertEqual(XCTWaiter.wait(for: [committed], timeout: 10), .completed, "Settings must commit the selected visibility.")
            XCTAssertTrue(removePhoto().exists && removePhoto().label == "Remove", "Zero visibility must preserve the photo already copied by Settings.")
            tapModelControl(app.buttons["Back to Joko"].firstMatch, "Back to Joko")
            tapModelControl(task, "the original wallpaper reading task")
            positionWallpaperSample(code, centerForReading: value == 90)
            XCTAssertFalse(app.staticTexts["Showing source. Open again to retry rendering."].firstMatch.exists)
            try captureWallpaperFrame("wallpaper-\(theme)-\(suffix)", checkReading: value == 90)
            if theme == "dark" && value == 90 { break }
            returnToPairedHome(from: "Original workspace PDF task")
            openPairedSettings()
        }
    }

    private func selectFixturePhoto() throws {
        // The private Photos picker can render thumbnails in a remote view
        // without exposing its cells to this app's XCTest query. Locate the
        // imported two-color image in the visible grid before tapping it.
        var target: CGVector?
        // The teardown capture can be much later than the final observation.
        // Count only frames actually examined during this single wait.
        let started = ProcessInfo.processInfo.systemUptime
        var frames = 0, firstFrameMs = -1, lastFrameMs = -1
        let photo = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let frame = XCUIScreen.main.screenshot().image.cgImage else { return false }
            target = self.fixturePhotoPosition(in: frame)
            lastFrameMs = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
            if frames == 0 { firstFrameMs = lastFrameMs }
            frames += 1
            return target != nil
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [photo], timeout: 25), .completed,
                       "The system picker must show the exact imported fixture photo. " +
                       "frames=\(frames) firstMs=\(firstFrameMs) lastMs=\(lastFrameMs) matched=\(target != nil)")
        let position = try XCTUnwrap(target)
        reportCheckpoint("wallpaper-thumbnail-found")
        app.coordinate(withNormalizedOffset: position).tap()
        reportCheckpoint("wallpaper-thumbnail-tapped")
    }

    private func sampledPixels(in image: CGImage, width: Int = 120) -> (Int, Int, [UInt8])? {
        guard image.width > 0, image.height > 0 else { return nil }
        let height = image.height * width / image.width
        let stride = width * 4
        var pixels = [UInt8](repeating: 0, count: stride * height)
        let drawn = pixels.withUnsafeMutableBytes { data -> Bool in
            guard let color = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: data.baseAddress, width: width, height: height,
                    bitsPerComponent: 8, bytesPerRow: stride, space: color,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
            else { return false }
            context.interpolationQuality = .none
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        return (width, height, pixels)
    }

    private func expectScreenColor(_ red: Int, _ green: Int, _ blue: Int) {
        let frame = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let image = XCUIScreen.main.screenshot().image.cgImage,
                  let (width, height, pixels) = self.sampledPixels(in: image) else { return false }
            var matches = 0
            for offset in stride(from: 0, to: pixels.count, by: 4) {
                if abs(Int(pixels[offset]) - red) <= 20 && abs(Int(pixels[offset + 1]) - green) <= 20
                    && abs(Int(pixels[offset + 2]) - blue) <= 20 { matches += 1 }
            }
            return matches * 20 > width * height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [frame], timeout: 20), .completed, "Expected the original plugin screen frame.")
    }

    private func fixturePhotoPosition(in image: CGImage) -> CGVector? {
        guard let (width, height, pixels) = sampledPixels(in: image) else { return nil }
        let stride = width * 4
        func matches(_ x: Int, _ y: Int, _ color: (Int, Int, Int)) -> Bool {
            let offset = y * stride + x * 4
            return abs(Int(pixels[offset]) - color.0) <= 24 && abs(Int(pixels[offset + 1]) - color.1) <= 24
                && abs(Int(pixels[offset + 2]) - color.2) <= 24
        }
        // Same sRGB swatches as writeWallpaperTestImage. Require two solid
        // halves at the same seam over multiple rows of one thumbnail.
        let left = (242, 16, 222), right = (18, 232, 46)
        let photos = (5..<(width - 5)).compactMap { x -> CGVector? in
            let rows = (height / 5..<(height * 4 / 5)).filter { y in
                matches(x - 5, y, left) && matches(x - 1, y, left) && matches(x, y, right) && matches(x + 4, y, right)
            }
            guard let top = rows.first, let bottom = rows.last, rows.count == bottom - top + 1,
                  rows.count >= 10, rows.count <= height / 3 else { return nil }
            return CGVector(dx: CGFloat(x) / CGFloat(width), dy: CGFloat(top + bottom) / CGFloat(2 * height))
        }
        return photos.count == 1 ? photos.first : nil
    }

    private struct DiagramNode {
        let reader: XCUIElement
        let width: Int
        let height: Int
        let pixels: Int
    }

    private func diagramNode(_ phase: String, in owner: XCUIElement, matching: (DiagramNode) -> Bool) throws -> DiagramNode {
        // The task composer is another WebView. Sample the visible reader in
        // the original Files window from exactly the frame exported as proof.
        let viewers = owner.descendants(matching: .any).matching(identifier: "files.diagram.viewer")
        let deadline = Date().addingTimeInterval(15)
        let reader = viewers.firstMatch
        var bounds: (screen: CGRect, frame: CGRect)?
        var observations = 0, captures = 0
        var last = "no viewer"
        repeat {
            defer { Thread.sleep(forTimeInterval: 0.2) }
            // The renderer can exist before WebKit has painted the SVG. Avoid
            // walking the whole accessibility tree again for each blank frame.
            if bounds == nil {
                observations += 1
                let count = viewers.count
                last = "viewers=\(count)"
                guard count == 1 else { continue }
                let screen = app.frame
                guard let frame = try? reader.snapshot().frame, screen.width > 0, screen.height > 0,
                      frame.width > screen.width * 0.7, frame.height > screen.height * 0.25,
                      screen.contains(frame), reader.isHittable else { last += " (bounds or hit test)"; continue }
                bounds = (screen, frame)
            }
            guard let (screen, frame) = bounds else { continue }
            let capture = app.screenshot()
            captures += 1
            // A relayout can move all the ink out of the old crop.
            if captures.isMultiple(of: 4) { bounds = nil }
            last = "capture=\(captures)"
            guard let pixels = capture.image.cgImage else { continue }
            let sx = CGFloat(pixels.width) / screen.width, sy = CGFloat(pixels.height) / screen.height
            let crop = CGRect(x: (frame.minX - screen.minX) * sx, y: (frame.minY - screen.minY) * sy,
                              width: frame.width * sx, height: frame.height * sy).integral
            last += " crop=\(crop)"
            guard let image = pixels.cropping(to: crop),
                  let (width, height, rgba) = sampledPixels(in: image, width: 390) else { continue }
            var left = width, right = -1, top = height, bottom = -1, total = 0
            for index in 0..<(width * height) {
                let offset = index * 4
                guard abs(Int(rgba[offset]) - 23) <= 15, abs(Int(rgba[offset + 1]) - 107) <= 15,
                      abs(Int(rgba[offset + 2]) - 204) <= 15 else { continue }
                let x = index % width, y = index / width
                left = min(left, x)
                right = max(right, x)
                top = min(top, y)
                bottom = max(bottom, y)
                total += 1
            }
            let across = right - left + 1, down = bottom - top + 1
            last += " size=\(across)x\(down) center=\(left),\(top)..\(right),\(bottom) pixels=\(total)"
            guard across >= 39, down >= 24, left < width / 2, right > width / 2,
                  top < height / 2, bottom > height / 2, total * 10 >= across * down * 7 else { continue }
            let node = DiagramNode(reader: reader, width: across, height: down, pixels: total)
            guard matching(node) else { continue }
            // Only admit and export the same frame with the original unique,
            // hittable reader still in exactly the same Files window bounds.
            guard viewers.count == 1, (try? reader.snapshot().frame) == frame,
                  app.frame == screen, reader.isHittable else {
                last += " (viewer or frame changed)"
                bounds = nil
                continue
            }
            print("Workspace diagram \(phase): width=\(across) height=\(down) pixels=\(total) observations=\(observations) captures=\(captures)")
            screenshot(phase, capture: capture)
            return node
        } while Date() < deadline
        throw NSError(domain: "JokoCI", code: 14, userInfo: [NSLocalizedDescriptionKey:
            "Missing painted Mermaid node for \(phase). observations=\(observations) captures=\(captures) last=\(last)."])
    }

    private func checkWorkspaceDiagram(returningTo title: String) throws {
        tapModelControl(app.buttons["Files"].firstMatch, "Files in the original diagram task")
        tapModelControl(app.buttons["Preview file zoom.mmd"].firstMatch, "the original Mermaid diagram")
        reportCheckpoint("diagram-preview-opened")
        let windows = app.windows.containing(.button, identifier: "Back to Files")
        let owner = windows.firstMatch
        let actions = owner.buttons.matching(NSPredicate(format: "label == %@", "Share zoom.mmd"))
        let share = actions.firstMatch
        // A window can relayout between separate XCTest queries. Read its bounds and the
        // complete set of matching buttons from one accessibility snapshot per observation.
        func shareButtons(_ element: XCUIElementSnapshot) -> [XCUIElementSnapshot] {
            var result: [XCUIElementSnapshot] = []
            if element.elementType == .button && element.label == "Share zoom.mmd" { result.append(element) }
            for child in element.children { result.append(contentsOf: shareButtons(child)) }
            return result
        }
        var previous: CGRect?
        var observations = 0
        var last = "no observation"
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            observations += 1
            let prior = previous
            previous = nil
            let count = windows.count
            last = "windows=\(count)"
            guard count == 1, let window = try? owner.snapshot() else { return false }
            let buttons = shareButtons(window)
            last += " buttons=\(buttons.count)"
            guard buttons.count == 1, let button = buttons.first else { return false }
            let frame = button.frame
            last += " bounds=\(window.frame) frame=\(frame) enabled=\(button.isEnabled)"
            guard !frame.isEmpty, !frame.isInfinite, window.frame.contains(frame), button.isEnabled else { return false }
            let hittable = share.isHittable
            last += " hittable=\(hittable) prior=\(String(describing: prior))"
            guard hittable else { return false }
            previous = frame
            return prior == frame
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: 10) == .completed else {
            let bounds = windows.allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            let buttons = app.buttons.matching(identifier: "Share zoom.mmd").allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            XCTFail("No stable zoom.mmd share action in its Files window. observations=\(observations), last=\(last), windows=\(bounds), actions=\(buttons).")
            return
        }
        reportCheckpoint("diagram-preview-ready")
        let initial = try diagramNode("diagram-original", in: owner) { _ in true }
        initial.reader.pinch(withScale: 2, velocity: 1.5)
        _ = try diagramNode("diagram-zoomed", in: owner) { node in
            node.width * 10 > initial.width * 14 && node.height * 10 > initial.height * 14
                && node.pixels * 10 > initial.pixels * 18
        }
        let source = owner.buttons["Source"].firstMatch
        tapPresentedButton(source, in: owner)
        wait(source, "selected == true")
        wait(initial.reader, "exists == false")
        let line = owner.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR value == %@", "flowchart LR", "flowchart LR")).firstMatch
        wait(line, "exists == true")
        screenshot("diagram-source")
        tapPresentedButton(owner.buttons["Rendered"].firstMatch, in: owner)
        wait(line, "exists == false")
        _ = try diagramNode("diagram-restored", in: owner) { node in
            abs(node.width - initial.width) <= 2 && abs(node.height - initial.height) <= 2
        }
        XCTAssertTrue(share.exists)
        tapPresentedButton(owner.buttons["Back to Files"].firstMatch, in: owner)
        tapPresentedButton(app.buttons["Back to Task"].firstMatch)
        _ = activeTaskTimeline(title)
        let receipt = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/diagram", method: "POST"))
        XCTAssertEqual(receipt["verified"], "true", "The original diagram bytes and the task's Run set must be unchanged.")
    }

    private func checkWorkspaceHtml(returningTo title: String) throws {
        func observe(_ phase: String) throws -> [String: String] {
            let result = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/guide-\(phase)", method: "POST"))
            XCTAssertEqual(result["verified"], "true", "The guide must still belong to the same task and Run set.")
            return result
        }
        let original = try observe("prepare")
        tapPresentedButton(app.buttons["Files"].firstMatch)
        // The new directory's grid can already be in the accessibility tree
        // while the preceding cells are still moving. Tap each exposed card once.
        let browsers = app.windows.containing(.button, identifier: "Back to Task")
        let browser = browsers.firstMatch
        wait(browser, "exists == true", timeout: 15)
        XCTAssertEqual(browsers.count, 1)
        tapPresentedButton(browser.buttons["Open directory html-guide"].firstMatch, in: browser)
        let cards = browser.buttons.matching(identifier: "Preview file large.html")
        let card = cards.firstMatch
        wait(card, "exists == true", timeout: 15)
        XCTAssertEqual(cards.count, 1)
        tapPresentedButton(card, in: browser)
        let windows = app.windows.containing(.button, identifier: "Back to Files")
        let owner = windows.firstMatch
        let address = owner.textFields["Page address"].firstMatch
        wait(address, "exists == true", timeout: 20)
        XCTAssertEqual(windows.count, 1)
        func checkAddress(_ expected: String) {
            let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", expected), object: address)
            XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 25), .completed, "Expected the original guide's page address.")
        }
        func content(_ label: String) -> XCUIElement {
            owner.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
        }
        func page(_ path: String, _ label: String, _ frame: String) {
            checkAddress(path)
            wait(content(label), "exists == true AND hittable == true", timeout: 45)
            screenshot(frame)
        }
        let entry = "html-guide/large.html", chapter = "html-guide/assets/large.htm#chapter"
        let link = "Open the guide", heading = "Large workspace chapter", revisedHeading = "Refreshed large workspace chapter"
        page(entry, link, "guide-link")
        tapPresentedButton(content(link), in: owner)
        page(chapter, heading, "guide-chapter")
        tapPresentedButton(owner.buttons["Previous page"].firstMatch, in: owner)
        page(entry, link, "guide-back")
        tapPresentedButton(owner.buttons["Next page"].firstMatch, in: owner)
        page(chapter, heading, "guide-forward")
        let revised = try observe("revise")
        XCTAssertEqual(revised["digest"], original["digest"])
        XCTAssertNotEqual(revised["chapter"], original["chapter"])
        let nextFrame = owner.buttons["Next page"].firstMatch.frame
        let refresh = owner.buttons.matching(identifier: "Refresh").allElementsBoundByIndex.filter { button in
            let rect = button.frame
            return rect.minX >= nextFrame.maxX && rect.minY < nextFrame.maxY && rect.maxY > nextFrame.minY
                && rect.maxY <= address.frame.minY && button.isEnabled && button.isHittable
        }
        XCTAssertEqual(refresh.count, 1)
        tapPresentedButton(try XCTUnwrap(refresh.first), in: owner)
        page(chapter, revisedHeading, "guide-refreshed")

        let site = try observe("website")
        let port = try XCTUnwrap(site["port"])
        let url = "http://127.0.0.1:\(port)/viewer"
        // Done belongs to the file preview here. Submit through the same URL field with Go.
        replaceText(address, with: url)
        XCTAssertEqual(windows.count, 1)
        XCTAssertTrue(address.hasFocus || app.keyboards.firstMatch.exists)
        address.typeText("\n")
        page(url, "Isolated website fixture", "guide-website")
        let back = owner.buttons["Back to file"].firstMatch
        wait(back, "exists == true AND hittable == true")
        wait(owner.buttons["Share address"].firstMatch, "exists == true AND enabled == true")
        for label in ["Source", "Share large.html", "Add large.html to composer", "Copy path"] {
            XCTAssertFalse(owner.buttons[label].firstMatch.exists)
        }
        tapPresentedButton(owner.buttons["Copy address"].firstMatch, in: owner)
        wait(owner.staticTexts["Address copied."].firstMatch, "exists == true")
        tap(address, atCenter: true)
        wait(app.keyboards.firstMatch, "exists == true")
        address.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: url.count))
        wait(address, "value == nil OR value == ''")
        address.press(forDuration: 0.8)
        let paste = try XCTUnwrap(visibleTextMenuAction("Paste"))
        paste.tap()
        checkAddress(url)
        screenshot("guide-pasted")
        tapPresentedButton(back, in: owner)
        // The website and the authenticated file use different WebViews and
        // text fields. Verify the reloaded document before reading its address.
        wait(content(revisedHeading), "exists == true AND hittable == true", timeout: 45)
        XCTAssertFalse(owner.buttons["Share address"].firstMatch.exists)
        XCTAssertTrue(owner.buttons["Share large.html"].firstMatch.exists)
        let returnedAddresses = owner.textFields.matching(identifier: "Page address")
        XCTAssertEqual(returnedAddresses.count, 1)
        let returned = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", chapter),
                                                  object: returnedAddresses.firstMatch)
        XCTAssertEqual(XCTWaiter.wait(for: [returned], timeout: 25), .completed, "Expected the original guide's chapter after leaving the website.")
        screenshot("guide-returned")
        tapPresentedButton(owner.buttons["Back to Files"].firstMatch, in: owner)
        tapPresentedButton(app.buttons["Back to Task"].firstMatch)
        _ = activeTaskTimeline(title)
        let closed = try observe("closed")
        XCTAssertEqual(closed["chapter"], revised["chapter"])
        XCTAssertEqual(closed["digest"], original["digest"])
        XCTAssertEqual(closed["privateHeaders"], "0")
    }

    private func checkProtectedWorkspacePdf(returningTo title: String) throws {
        let name = "protected-reading.pdf"
        let before = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/before", method: "POST"))
        XCTAssertEqual(before["verified"], "true", "The original task's Run set must be recorded before opening the PDF.")
        tapModelControl(app.buttons["Files"].firstMatch, "Files in the original Workspace task")
        tapModelControl(app.buttons["Preview file \(name)"].firstMatch, "the original encrypted Workspace file")

        let preview = app.windows.containing(.button, identifier: "Back to Files").element
        let viewer = preview.webViews
        let field = viewer.secureTextFields["PDF password"].firstMatch
        let open = viewer.buttons["Open"].firstMatch
        func submitPassword(_ value: String) {
            wait(field, "exists == true AND hittable == true AND enabled == true", timeout: 25)
            waitForStableLayout(field, in: preview, requireButton: true)
            field.tap()
            wait(app.keyboards.firstMatch, "exists == true")
            field.typeText(value)
            tapPresentedButton(open, in: preview)
        }
        submitPassword("incorrect-reader-code")
        let rejected = viewer.staticTexts["Incorrect password. Try again."].firstMatch
        wait(rejected, "exists == true", timeout: 20)
        screenshot("protected-pdf-rejected-password")
        submitPassword("reader-demo")
        let page = viewer.staticTexts["Quartz River"].firstMatch
        wait(page, "exists == true AND hittable == true", timeout: 30)
        wait(field, "exists == false")
        screenshot("protected-pdf-open")

        let shareButton = app.buttons["Share \(name)"].firstMatch
        tapModelControl(shareButton, "Share for the original encrypted PDF")
        let closePredicate = NSPredicate(format: "label == %@ OR label == %@ OR label == %@",
            "Close", "Cancel", "Close share sheet")
        var close = app.buttons.matching(closePredicate).firstMatch
        // The compact system sheet can group the filename and PDF size into
        // one accessibility label and offer no Close button. Require both the
        // original file and a visible system activity before checking its lease.
        let headerPredicate = NSPredicate(
            format: "label MATCHES %@", #"protected-reading(?:\.pdf)?(?:[,\n ]+\s*PDF [\s\S]*)?"#)
        var sharedFiles = app.descendants(matching: .any).matching(headerPredicate)
        let savePredicate = NSPredicate(format: "label MATCHES %@ OR identifier IN %@", #"Save\s+to\s+Files"#,
            ["com.apple.DocumentManagerUICore.SaveToFiles", "com.apple.UIKit.activity.SaveToFiles"])
        var files = app.descendants(matching: .any).matching(savePredicate).firstMatch
        // The compact sheet can retain a zero-sized Save to Files group even
        // after its real activity rows have settled. Check actual controls in
        // both rows under the PDF header, without opening any destination.
        let activityPredicate = NSCompoundPredicate(orPredicateWithSubpredicates: [
            savePredicate, NSPredicate(format: "label IN %@", ["Preview", "Markup", "Print", "Copy"])
        ])
        var activities = app.descendants(matching: .any).matching(activityPredicate)
        let window = app.windows.firstMatch
        let bounds = window.frame
        func screenFrame(_ element: XCUIElement) -> CGRect? {
            guard element.exists, let frame = try? element.snapshot().frame,
                  !frame.isEmpty, !frame.isInfinite, bounds.contains(frame) else { return nil }
            return frame
        }
        func actionable(_ element: XCUIElement) -> Bool {
            guard let frame = screenFrame(element) else { return false }
            Thread.sleep(forTimeInterval: 0.15)
            return screenFrame(element) == frame && element.isEnabled && element.isHittable
        }
        func activityBelow(_ header: CGRect) -> XCUIElement? {
            guard files.exists else { return nil }
            return activities.allElementsBoundByIndex.first { activity in
                guard let frame = screenFrame(activity), frame.minY >= header.maxY else { return false }
                return actionable(activity)
            }
        }
        var observedHeader: XCUIElement?
        var observedActivity: XCUIElement?
        func observeSheet(timeout: TimeInterval) -> Bool {
            // These queries cross into a separate accessibility process. A
            // predicate waiter can interrupt an in-flight remote snapshot.
            // Poll serially, discarding any result outside the original budget.
            let clock = ProcessInfo.processInfo
            let deadline = clock.systemUptime + timeout
            repeat {
                if files.exists || close.exists {
                    // Re-resolve the elements each time as the sheet attaches.
                    // File names can also match rows in the underlying browser.
                    guard clock.systemUptime < deadline else { return false }
                    for file in sharedFiles.allElementsBoundByIndex.reversed() {
                        guard clock.systemUptime < deadline else { return false }
                        guard let frame = screenFrame(file) else { continue }
                        let activity = activityBelow(frame)
                        guard activity != nil || actionable(close), screenFrame(file) == frame else { continue }
                        guard clock.systemUptime < deadline else { return false }
                        observedHeader = file
                        observedActivity = activity
                        return true
                    }
                }
                let remaining = deadline - clock.systemUptime
                if remaining > 0 { Thread.sleep(forTimeInterval: min(0.25, remaining)) }
            } while clock.systemUptime < deadline
            return false
        }
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func resolveActivities() {
            let systemOwnsSheet = !app.descendants(matching: .any).matching(savePredicate).firstMatch.exists
                && system.descendants(matching: .any).matching(savePredicate).firstMatch.exists
            let owner: XCUIApplication = systemOwnsSheet ? system : app
            let headers = owner.descendants(matching: .any).matching(headerPredicate)
            sharedFiles = headers.firstMatch.exists ? headers : app.descendants(matching: .any).matching(headerPredicate)
            close = owner.buttons.matching(closePredicate).firstMatch
            files = owner.descendants(matching: .any).matching(savePredicate).firstMatch
            activities = owner.descendants(matching: .any).matching(activityPredicate)
        }
        var expanded = false
        var headingStage = "not-requested"
        func compactHeading() -> CGRect? {
            guard sharedFiles.firstMatch.exists,
                  let first = protectedShareHeading(in: bounds, stage: &headingStage),
                  let second = protectedShareHeading(in: bounds, stage: &headingStage),
                  abs(first.midX - second.midX) < 3, abs(first.midY - second.midY) < 3 else { return nil }
            return second
        }
        var visible = observeSheet(timeout: 10)
        if !visible {
            // On a compact iOS sheet accessibility can expose only the file
            // heading. Expand that exact sheet, never a share destination.
            // Recognition is only for the drag. The native controls, lease,
            // dismissal and original task must still pass every check.
            for _ in 0..<5 {
                resolveActivities()
                if !expanded && !files.exists && !actionable(close), let heading = compactHeading() {
                    // While the remote view is attaching, the matching AX labels
                    // can still belong to the underlying Files list. Use only the
                    // measured compact header for the gesture and query AX anew.
                    let top = window.coordinate(withNormalizedOffset: .zero)
                    let start = top.withOffset(CGVector(dx: heading.midX - bounds.minX, dy: heading.minY - bounds.minY - 5))
                    let end = top.withOffset(CGVector(dx: heading.midX - bounds.minX, dy: bounds.height * 0.22))
                    start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
                    expanded = true
                    resolveActivities()
                }
                visible = observeSheet(timeout: 5)
                if visible { break }
            }
        }
        guard visible, let sharedFile = observedHeader else {
            XCTFail("The encrypted PDF must have a visible activity or Close. Headers \(sharedFiles.count), activities \(activities.count), Files \(files.exists), Close \(close.exists), heading stage \(headingStage), expansion attempted \(expanded).")
            return
        }
        let shared = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/share", method: "POST"))
        XCTAssertEqual(shared["verified"], "true", "The system share must lease the original encrypted bytes.")
        screenshot("protected-pdf-system-share")
        let verifiedFiles = files
        if actionable(close) {
            tap(close, atCenter: true)
        } else if let activity = observedActivity, actionable(activity) {
            // Pull the measured header down. Do not select any share destination.
            let header = sharedFile.frame
            guard bounds.contains(header), header.maxY < bounds.maxY - 40, activity.frame.minY >= header.maxY else {
                XCTFail("The original PDF must be in the system sheet header.")
                return
            }
            let top = window.coordinate(withNormalizedOffset: .zero)
            let start = top.withOffset(CGVector(dx: header.midX - bounds.minX, dy: header.midY - bounds.minY))
            let end = top.withOffset(CGVector(dx: header.midX - bounds.minX, dy: bounds.height - 32))
            // A slow pull can settle back into the compact sheet. Release
            // with downward velocity, and only repeat on the same PDF sheet.
            start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
            let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: files)
            if XCTWaiter.wait(for: [dismissed], timeout: 3) == .timedOut,
               actionable(sharedFile), actionable(activity), bounds.contains(sharedFile.frame) {
                sharedFile.swipeDown(velocity: .fast)
            }
        } else {
            XCTFail("The verified system activity disappeared before dismissal.")
            return
        }
        // A collapsed sheet can remount its remote view. The previous header
        // may now resolve to the identically named file behind the activity.
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: files)
        if XCTWaiter.wait(for: [gone], timeout: 3) == .timedOut {
            resolveActivities()
            let header = sharedFiles.allElementsBoundByIndex.reversed().compactMap { file -> CGRect? in
                guard let frame = screenFrame(file), frame.minY > bounds.midY,
                      activityBelow(frame) != nil, screenFrame(file) == frame else { return nil }
                return frame
            }.first
            if files.exists, let heading = header ?? compactHeading(), heading.minY > bounds.midY, files.exists {
                // Only touch the empty backdrop, well above the sheet.
                window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).tap()
                let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: files)
                if XCTWaiter.wait(for: [closed], timeout: 3) == .timedOut {
                    resolveActivities()
                    if files.exists, let measured = compactHeading(), files.exists {
                        // Pull from the margin between the top edge and the
                        // filename, outside both the preview and action rows.
                        let top = window.coordinate(withNormalizedOffset: .zero)
                        let dx = measured.midX - bounds.minX
                        let start = top.withOffset(CGVector(dx: dx, dy: measured.minY - bounds.minY - 12))
                        let end = top.withOffset(CGVector(dx: dx, dy: bounds.height - 4))
                        start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
                    }
                }
            }
        }
        wait(verifiedFiles, "exists == false", timeout: 15)
        resolveActivities()
        wait(files, "exists == false", timeout: 15)
        wait(shareButton, "exists == true AND enabled == true AND hittable == true", timeout: 15)
        // A dismissing system activity can reveal enabled controls before
        // the preview accepts touches. Require a stable native hit target on
        // each screen, as for the unprotected PDF, with one tap per control.
        let backToFiles = app.buttons["Back to Files"].firstMatch
        tapPresentedButton(backToFiles)
        wait(backToFiles, "exists == false", timeout: 15)
        tapPresentedButton(app.buttons["Back to Task"].firstMatch)
        // The task header used before opening Files may have unmounted.
        // Require its exact title and a live timeline in the returned task.
        _ = activeTaskTimeline(title)
        let after = try XCTUnwrap(pdfFixtureInput("ci-protected-pdf/after", method: "POST"))
        XCTAssertEqual(after["verified"], "true", "Opening, rejecting, unlocking and sharing must leave the original Runs intact.")
    }

    private func protectedShareHeading(in bounds: CGRect, stage: inout String) -> CGRect? {
        stage = "capture"
        guard let image = XCUIScreen.main.screenshot().image.cgImage else { return nil }
        // The small activity captions occupy only a fraction of a portrait
        // screenshot. Measure them in the compact sheet's own pixel region.
        let pixels = CGRect(x: 0, y: CGFloat(image.height / 2), width: CGFloat(image.width),
                            height: CGFloat(image.height - image.height / 2))
        typealias Line = (text: String, candidates: [String], frame: CGRect)
        let xScale = bounds.width / CGFloat(image.width)
        let yScale = bounds.height / CGFloat(image.height)
        var recognitionErrors: [String] = []
        func recognize(_ region: CGRect, fast: Bool = false) -> [Line] {
            let crop = region.integral.intersection(pixels)
            guard !crop.isEmpty, let part = image.cropping(to: crop) else { return [] }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = fast ? .fast : .accurate
            request.recognitionLanguages = ["en-US"]
            request.usesLanguageCorrection = false
            request.customWords = ["protected-reading", "PDF Document", "Save to Files", "Markup"]
            request.minimumTextHeight = 0.008
            do { try VNImageRequestHandler(cgImage: part).perform([request]) }
            catch {
                let failure = error as NSError
                recognitionErrors.append("\(fast ? "fast" : "accurate") \(failure.domain) \(failure.code)")
                return []
            }
            return (request.results ?? []).compactMap { observation -> Line? in
                let texts = observation.topCandidates(5).map { $0.string.trimmingCharacters(in: .whitespacesAndNewlines) }
                guard let first = texts.first else { return nil }
                let box = observation.boundingBox
                let frame = CGRect(x: bounds.minX + (crop.minX + box.minX * crop.width) * xScale,
                                   y: bounds.minY + (crop.minY + (1 - box.maxY) * crop.height) * yScale,
                                   width: box.width * crop.width * xScale, height: box.height * crop.height * yScale)
                return (first, texts, frame)
            }
        }
        // The accurate recognizer can return no observations on the compact
        // sheet. Retry that same capture with Vision's fast recognizer. Both
        // captures still need the exact title, type and complete activity row.
        let accurateLines = recognize(pixels)
        let lines = accurateLines.isEmpty ? recognize(pixels, fast: true) : accurateLines
        func exactHeadings(_ observations: [Line]) -> [CGRect] {
            observations.compactMap { line -> CGRect? in
                guard line.frame.minY > bounds.midY, line.frame.maxY < bounds.minY + bounds.height * 0.8,
                      line.candidates.contains("protected-reading") || line.candidates.contains("protected-reading.pdf")
                else { return nil }
                return line.frame
            }
        }
        var headers = exactHeadings(lines)
        // The padlock can be grouped with the title. Isolate the line directly
        // above the PDF type at its measured leading edge, never at a guessed
        // screen position. The title must still be exact and unique in both captures.
        let documents = lines.filter { $0.text.hasPrefix("PDF Document") }
        if headers.isEmpty, documents.count == 1, let type = documents.first?.frame {
            let left = (type.minX - bounds.minX - 4) / xScale
            let region = CGRect(x: left, y: (type.minY - bounds.minY - 44) / yScale,
                                width: pixels.maxX - left, height: 44 / yScale)
            headers = exactHeadings(recognize(region))
            if headers.isEmpty { headers = exactHeadings(recognize(region, fast: true)) }
        }
        stage = "file-heading (accurate \(accurateLines.count), lines \(lines.count), types \(documents.count), exact \(headers.count), errors \(recognitionErrors))"
        guard headers.count == 1, let header = headers.first else { return nil }
        stage = "file-type"
        guard let pdf = lines.first(where: { $0.text.hasPrefix("PDF Document") && $0.frame.midY > header.midY
                  && abs($0.frame.minX - header.minX) < 12 && $0.frame.midY - header.midY < 48 })
        else { return nil }
        stage = "activity-captions"
        let captions = lines.filter { $0.frame.minY > pdf.frame.maxY }
        let labels = captions.flatMap { $0.text.split(whereSeparator: \.isWhitespace) }
        // Vision may split one caption into several observations in arbitrary
        // order. Require the complete label on one row, ordered left to right.
        let hasSave = captions.contains { anchor in
            let row = captions.filter { abs($0.frame.midY - anchor.frame.midY) < 6 }
                .sorted { $0.frame.minX < $1.frame.minX }
                .flatMap { $0.text.split(whereSeparator: \.isWhitespace) }
            return row.joined(separator: " ").contains("Save to Files")
        }
        guard hasSave, labels.contains("Preview"),
              ["Copy", "Markup", "Print"].filter({ labels.contains(Substring($0)) }).count >= 2 else { return nil }
        stage = "measured"
        return header
    }

    private func checkPartnerWallpapers(_ owners: [String: String]) throws {
        let aster = try XCTUnwrap(owners["asterId"])
        let beryl = try XCTUnwrap(owners["berylId"])
        XCTAssertFalse(aster.isEmpty || beryl.isEmpty)
        XCTAssertNotEqual(aster, beryl)
        func control(_ key: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: "settings.wallpaper.\(key)").firstMatch
        }
        func open(_ id: String) {
            tapModelControl(app.buttons["Open menu"].firstMatch, "the current Home menu")
            tapModelControl(app.buttons["Partners"].firstMatch, "the current Partner directory")
            let settings = app.buttons.matching(identifier: "partnerDirectory.settings." + id)
            let row = settings.firstMatch
            wait(row, "exists == true AND enabled == true", timeout: 30)
            XCTAssertEqual(settings.count, 1)
            tapModelControl(row, "the original Partner's settings")
            wait(control("follow"), "exists == true", timeout: 30)
            XCTAssertFalse(control("visibility").exists)
            XCTAssertFalse(control("blur").exists)
        }
        func committed(_ selected: String, _ other: String) {
            // A pending write disables all controls, including the selected mode.
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                let active = control(selected), alternate = control(other)
                return active.exists && !active.isEnabled && alternate.exists && alternate.isEnabled && !control("saving").exists
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed,
                           "The Partner must commit \(selected) and keep \(other) available.")
        }
        func close(_ name: String) {
            tapModelControl(app.buttons["Close"].firstMatch, "Close Partner settings")
            wait(control("follow"), "exists == false")
            let identity = app.buttons.matching(identifier: "partner.header.identity").firstMatch
            wait(identity, "exists == true AND hittable == true")
            XCTAssertEqual(identity.label, name)
            let back = app.buttons.matching(identifier: "task.header.back").firstMatch
            wait(back, "exists == true AND hittable == true")
            XCTAssertEqual(back.label, "Back to Tasks")
            tapModelControl(back, "the original Partner task's Back action")
            wait(identity, "exists == false")
            wait(app.buttons["Open menu"].firstMatch, "exists == true AND hittable == true")
        }
        open(aster)
        committed("follow", "mode.off")
        tapModelControl(control("aurora"), "Aster's Aurora wallpaper")
        committed("mode.static", "mode.dynamic")
        tapModelControl(control("mode.dynamic"), "Aster's moving wallpaper")
        committed("mode.dynamic", "mode.static")
        screenshot("partner-wallpaper-dynamic")
        close("Aster")

        open(beryl)
        committed("follow", "mode.off")
        XCTAssertFalse(control("mode.dynamic").exists)
        screenshot("partner-wallpaper-independent")
        close("Beryl")

        open(aster)
        committed("mode.dynamic", "mode.static")
        screenshot("partner-wallpaper-reopened")
        tapModelControl(control("mode.off"), "turning off only Aster's wallpaper")
        committed("mode.off", "follow")
        tapModelControl(control("follow"), "Aster following the application wallpaper again")
        committed("follow", "mode.off")
        XCTAssertFalse(control("mode.dynamic").exists)
        screenshot("partner-wallpaper-follow")
        close("Aster")
    }

    private func localGroupRows(id: String, name: String, timeout: TimeInterval) -> XCUIElementQuery {
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND identifier ENDSWITH %@ AND label == %@",
            "home.partners.group.", "." + id, name))
        let more = app.buttons.matching(identifier: "home.partners.showAll")
        let deadline = Date().addingTimeInterval(timeout)
        var expanded = false
        repeat {
            let row = rows.firstMatch
            if row.exists && row.isEnabled && row.isHittable { return rows }
            if !expanded && more.count == 1 && more.firstMatch.isHittable {
                expanded = true
                tapPresentedButton(more.firstMatch)
            }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < deadline
        XCTFail("The original paired group was unavailable in the Home directory.")
        return rows
    }

    private func checkGroupHtml(id: String, name: String) throws {
        let rows = localGroupRows(id: id, name: name, timeout: 10)
        let files = try XCTUnwrap(pdfFixtureInput("ci-group/html-prepare", method: "POST", timeout: 45))
        XCTAssertEqual(files["verified"], "true")
        XCTAssertEqual(files["groupId"], id)
        XCTAssertEqual(rows.count, 1)
        tapPresentedButton(rows.firstMatch)

        let title = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ AND label == %@", "partnerGroups.title." + id, name)).firstMatch
        let source = app.buttons["Source"].firstMatch
        let rendered = app.buttons["Rendered"].firstMatch
        func open(_ name: String) {
            wait(title, "exists == true AND hittable == true", timeout: 25)
            let attachments = app.buttons.matching(NSPredicate(format: "label == %@", name))
            wait(attachments.firstMatch, "exists == true AND enabled == true AND hittable == true", timeout: 25)
            XCTAssertEqual(attachments.count, 1)
            tapPresentedButton(attachments.firstMatch)
            wait(source, "exists == true AND enabled == true AND hittable == true", timeout: 25)
            wait(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", name)).firstMatch, "exists == true")
        }
        func inspect(_ heading: String, _ frame: String) {
            wait(rendered, "exists == true AND selected == true")
            let text = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", heading)).firstMatch
            wait(text, "exists == true AND hittable == true", timeout: 35)
            XCTAssertFalse(app.webViews.staticTexts["Scripts ran"].firstMatch.exists)
            screenshot(frame)
        }
        open("garden.html")
        inspect("Quiet garden", "group-html-inline")
        tapPresentedButton(source)
        wait(source, "exists == true AND selected == true")
        XCTAssertFalse(app.buttons["Copy this page"].firstMatch.exists)
        tapPresentedButton(app.buttons["Copy source"].firstMatch)
        wait(app.staticTexts["Copied."].firstMatch, "exists == true")
        tapPresentedButton(app.buttons["Find"].firstMatch)
        let search = app.textFields["Find in file"].firstMatch
        wait(search, "exists == true AND hittable == true")
        wait(app.keyboards.firstMatch, "exists == true")
        search.press(forDuration: 0.8)
        let paste = try XCTUnwrap(visibleTextMenuAction("Paste"))
        paste.tap()
        wait(app.staticTexts["1/1"].firstMatch, "exists == true")
        let copied = try XCTUnwrap(search.value as? String)
        XCTAssertEqual(String(copied.utf8.count), files["inlineBytes"])
        let digest = SHA256.hash(data: Data(copied.utf8)).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(digest, files["inline"])
        screenshot("group-html-pasted")
        tapPresentedButton(rendered)
        wait(rendered, "exists == true AND selected == true")
        wait(search, "exists == false")
        tapPresentedButton(app.buttons["Close"].firstMatch)
        wait(source, "exists == false")
        open("mountain.html")
        inspect("Silver peak", "group-html-paged")
        tapPresentedButton(source)
        wait(source, "exists == true AND selected == true")
        wait(app.buttons["Wrap"].firstMatch, "exists == true AND enabled == true")
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Archive source")).firstMatch,
             "exists == true AND hittable == true", timeout: 20)
        screenshot("group-html-source")
        tapPresentedButton(rendered)
        inspect("Silver peak", "group-html-rendered")

        XCUIDevice.shared.press(.home)
        let background = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.app.state == .runningBackground || self.app.state == .runningBackgroundSuspended
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [background], timeout: 15), .completed)
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
        wait(source, "exists == false")
        open("mountain.html")
        inspect("Silver peak", "group-html-reopened")
        tapPresentedButton(app.buttons["Close"].firstMatch)
        wait(source, "exists == false")
        wait(title, "exists == true AND hittable == true")
        wait(app.buttons["mountain.html"].firstMatch, "exists == true AND enabled == true AND hittable == true")
        let closed = try XCTUnwrap(pdfFixtureInput("ci-group/html-closed", method: "POST"))
        XCTAssertEqual(closed, files, "The original idle group, both file digests and zero pixel requests must survive reopening.")
        tapPresentedButton(app.buttons["Back"].firstMatch)
    }

    private func checkOriginalGroups() throws {
        // Creating the two groups publishes a new Partner directory. Finish the
        // original task's single Back gesture before changing that directory.
        returnToPairedHome(from: "Original workspace PDF task")
        reportCheckpoint("group-photo-home-restored")
        let groups = try XCTUnwrap(pdfFixtureInput("ci-group/prepare", method: "POST", timeout: 45))
        XCTAssertEqual(groups["verified"], "true")
        wait(app.buttons["Open menu"].firstMatch, "exists == true AND enabled == true AND hittable == true")
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "task.header.back").count, 0)
        reportCheckpoint("group-photo-directory-ready")
        try checkPartnerWallpapers(groups)
        for kind in ["local", "network"] {
            if kind == "network" {
                tapModelControl(app.buttons["Back"].firstMatch, "the ordinary group from Settings")
                tapModelControl(app.buttons["Back"].firstMatch, "the Partner directory from the ordinary group")
                tapModelControl(app.buttons["Group conversations"].firstMatch, "the network group directory")
            }
            let name = try XCTUnwrap(groups[kind])
            let id = try XCTUnwrap(groups[kind + "Id"])
            XCTAssertFalse(id.isEmpty)
            // The network row also speaks its members and unread state. Select
            // the hosted room by identity and verify its exact title on entry.
            let rows = kind == "local"
                ? localGroupRows(id: id, name: name, timeout: 35)
                : app.buttons.matching(identifier: "partnerNetwork.hosted." + id)
            let row = rows.firstMatch
            if kind == "network" {
                wait(row, "exists == true AND enabled == true AND hittable == true", timeout: 35)
            }
            XCTAssertEqual(rows.count, 1, "The original \(kind) group must have a unique row.")
            tapModelControl(row, "the original \(kind) group")
            // A native heading can be exposed with a different XCUIElementType.
            // Require the original visible room's identifier and exact spoken name.
            let titleId = (kind == "local" ? "partnerGroups.title." : "partnerNetwork.hostedTitle.") + id
            let titles = app.descendants(matching: .any).matching(NSPredicate(
                format: "identifier == %@ AND label == %@", titleId, name))
            let title = titles.firstMatch
            waitForStableLayout(title, timeout: 25)
            wait(title, "exists == true AND hittable == true", timeout: 25)
            XCTAssertEqual(titles.count, 1, "The original \(kind) title must be unique.")
            tapModelControl(app.buttons["Group settings"].firstMatch, "Settings for the original \(kind) group")
            tapModelControl(app.buttons["Choose photo"].firstMatch, "the system picker for the original \(kind) group")
            try selectFixturePhoto()
            tapModelControl(app.buttons["Choose"].firstMatch, "confirm the native crop for the original \(kind) group")
            let saved = try XCTUnwrap(pdfFixtureInput("ci-group/\(kind)-set", method: "POST", timeout: 40))
            XCTAssertEqual(saved["verified"], "true")
            XCTAssertEqual(saved["digest"]?.count, 64)
            let reset = app.buttons["Reset avatar"].firstMatch
            wait(reset, "exists == true AND hittable == true AND enabled == true")
            screenshot("\(kind)-group-photo")
            tapModelControl(reset, "reset the original \(kind) group photo")
            wait(reset, "exists == false")
            if kind == "network" {
                func press(_ label: String) {
                    tapModelControl(app.buttons[label].firstMatch, label)
                }
                press("Invite people")
                let validity = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Single use, valid until ")).firstMatch
                wait(validity, "exists == true AND hittable == true")
                press("Copy")
                wait(app.staticTexts["Invitation copied"].firstMatch, "exists == true")
                press("Revoke this link")
                press("Cancel")
                press("Revoke this link")
                press("Confirm")
                wait(app.staticTexts["Invitation revoked"].firstMatch, "exists == true AND hittable == true")
            }
            let cleared = try XCTUnwrap(pdfFixtureInput("ci-group/\(kind)-reset", method: "POST"))
            XCTAssertEqual(cleared["verified"], "true")
        }
        tapPresentedButton(app.buttons["Back to group"].firstMatch)
        wait(app.buttons["Group settings"].firstMatch, "exists == true AND hittable == true")
        tapPresentedButton(app.buttons["Back to Group conversations"].firstMatch)
        wait(app.buttons["Show archived and past groups"].firstMatch, "exists == true AND hittable == true")
        tapPresentedButton(app.buttons["Back to Partners"].firstMatch)
        try checkGroupHtml(id: XCTUnwrap(groups["localId"]), name: XCTUnwrap(groups["local"]))
    }

    // A native transition can leave an outgoing list in the accessibility tree.
    // Bind gestures to a visible, hittable timeline only after the actual task has opened.
    private func activeTaskTimeline(_ title: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        waitForTaskRead(title, timeout: 30, file: file, line: line)
        let timelines = app.descendants(matching: .any).matching(identifier: "task.timeline")
        let header = app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch
        var selected: XCUIElement?
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard header.exists, header.label == title else { return false }
            let candidates = timelines.allElementsBoundByIndex.filter { element in
                guard let frame = try? element.snapshot().frame else { return false }
                let visible = frame.intersection(self.app.frame)
                return !visible.isNull && visible.width > 0 && visible.height > 0 && element.isHittable
            }
            selected = candidates.first(where: { $0.elementType == .scrollView }) ?? candidates.first
            return selected != nil
        }, object: nil)
        if XCTWaiter.wait(for: [ready], timeout: 30) != .completed {
            let frames = timelines.allElementsBoundByIndex.compactMap { try? $0.snapshot().frame }
            XCTFail("No active task timeline. headerMatched=\(header.exists && header.label == title), frames=\(frames), handoff=\(app.buttons["task.runtimeHandoff.toggle"].firstMatch.exists)", file: file, line: line)
        }
        let timeline = selected ?? timelines.firstMatch
        wait(timeline, "exists == true AND hittable == true", file: file, line: line)
        return timeline
    }

    private func checkOriginalRuntimeHandoff() throws {
        let receipt = try XCTUnwrap(pdfFixtureInput("ci-runtime-handoff", method: "POST"))
        XCTAssertEqual(receipt["verified"], "true")
        let metrics = try XCTUnwrap(receipt["metrics"])
        let preview = try XCTUnwrap(receipt["preview"])
        let words = preview.split(whereSeparator: \.isWhitespace).map { NSRegularExpression.escapedPattern(for: String($0)) }
        let previewLabel = "\\s*" + words.joined(separator: "\\s+") + "\\s*"
        let previewText = app.descendants(matching: .any).matching(NSPredicate(
            format: "label MATCHES %@ OR value MATCHES %@", previewLabel, previewLabel)).firstMatch
        returnToPairedHome(from: "Codex project history checkpoint")
        tapModelControl(app.buttons["Open task Original mobile handoff task"].firstMatch, "the paired task with the original handoff")
        let timeline = activeTaskTimeline("Original mobile handoff task")
        let toggle = timeline.buttons.matching(identifier: "task.runtimeHandoff.toggle")
        let view = toggle.matching(NSPredicate(format: "label == %@", "View handoff")).firstMatch
        let hide = toggle.matching(NSPredicate(format: "label == %@", "Hide handoff")).firstMatch
        let status = app.staticTexts["Sent to the runtime"].firstMatch
        let summary = app.staticTexts.matching(NSPredicate(format: "label == %@", metrics)).firstMatch
        let loading = app.staticTexts["Loading handoff"].firstMatch
        let failed = app.staticTexts["Handoff preview is unavailable"].firstMatch
        let pending = app.staticTexts["Waiting to send"].firstMatch
        let header = app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch
        // FlatList may publish a control outside the visible timeline. Querying
        // its activation point there raises an XCTest failure before the swipe.
        func visible(_ element: XCUIElement, button: Bool = true) -> Bool {
            guard header.exists, header.label == "Original mobile handoff task",
                  element.exists, let frame = try? element.snapshot().frame,
                  !frame.isEmpty, !frame.isInfinite else { return false }
            let viewport = timeline.frame.intersection(app.frame)
            guard !viewport.isEmpty, !viewport.isInfinite else { return false }
            if button {
                guard viewport.contains(frame), element.isEnabled else { return false }
            } else if viewport.intersection(frame).isEmpty { return false }
            return element.isHittable
        }
        func reveal(_ element: XCUIElement, earlier: Bool, button: Bool = true, scroll: Bool = true) throws {
            // A long handoff can span more than four drags. Once mounted,
            // navigate by the measured distance during the observation window.
            var searches = 0
            let deadline = ProcessInfo.processInfo.systemUptime + 15
            repeat {
                if visible(element, button: button) { return }
                guard header.exists, header.label == "Original mobile handoff task" else { break }
                guard scroll else {
                    Thread.sleep(forTimeInterval: 0.2)
                    continue
                }
                let viewport = timeline.frame.intersection(app.frame)
                if !viewport.isEmpty, !viewport.isInfinite, element.exists,
                   let frame = try? element.snapshot().frame, !frame.isEmpty, !frame.isInfinite {
                    // Once the row is mounted, use its actual side of the viewport.
                    // Drag the list margin outside the selectable assistant text.
                    if viewport.contains(frame) {
                        Thread.sleep(forTimeInterval: 0.2)
                        continue
                    }
                    let limit = viewport.height * 0.56
                    let delta = max(-limit, min(limit, viewport.midY - frame.midY))
                    let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.06, dy: delta > 0 ? 0.2 : 0.8))
                    start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: delta)),
                                withVelocity: .slow, thenHoldForDuration: 0.2)
                } else if searches < 4 {
                    searches += 1
                    if earlier { timeline.swipeDown() } else { timeline.swipeUp() }
                } else {
                    Thread.sleep(forTimeInterval: 0.2)
                }
            } while ProcessInfo.processInfo.systemUptime < deadline
            let frame = try? element.snapshot().frame
            throw NSError(domain: "JokoHandoff", code: 1, userInfo: [NSLocalizedDescriptionKey:
                "Original handoff never became hittable. element=\(String(describing: frame)), timeline=\(timeline.frame), earlier=\(earlier)."])
        }
        try reveal(view, earlier: true)
        XCTAssertTrue(summary.waitForExistence(timeout: 15), "The displayed coverage, work items and token count must match the service receipt.")
        XCTAssertFalse(previewText.exists)
        reportCheckpoint("handoff-metrics-matched")
        tapPresentedButton(view)
        reportCheckpoint("handoff-view-tapped")
        if !hide.waitForExistence(timeout: 5), header.exists, header.label == "Original mobile handoff task",
           visible(view), summary.exists, !previewText.exists, !status.exists,
           !loading.exists, !failed.exists, !pending.exists, !hide.exists {
            waitForStableLayout(view, requireButton: true)
            if view.exists && view.label == "View handoff" && !hide.exists && !status.exists && summary.exists {
                view.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                reportCheckpoint("handoff-view-retapped")
            }
        }
        XCTAssertTrue(status.waitForExistence(timeout: 20),
                      "The original handoff did not show consumed status. collapsed=\(view.exists), expanded=\(hide.exists), loading=\(loading.exists), failed=\(failed.exists), pending=\(pending.exists)")
        reportCheckpoint("handoff-consumed")
        try reveal(previewText, earlier: false, button: false)
        screenshot("original-runtime-handoff")
        try reveal(hide, earlier: true)
        tapPresentedButton(hide)
        try reveal(view, earlier: true, scroll: false)
        XCTAssertFalse(previewText.exists)
        screenshot("original-runtime-handoff-closed")
    }

    // Resolve the live editable WebKit descendant again after navigation.
    // The WebView wrapper can carry the same accessibility label as the textbox.
    private var taskMessageEditors: XCUIElementQuery {
        taskMessageEditors(in: app)
    }

    private func taskMessageEditors(in container: XCUIElement) -> XCUIElementQuery {
        container.webViews.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND (elementType == %d OR elementType == %d)", "Task message",
            XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue))
    }

    // Applying a paired draft changes the WebView height. Wait for the text
    // field in the original task window to settle before the single focus tap.
    private func focusTaskEditor(title: String, checkpoint: String, requireClosedKeyboard: Bool = false) throws {
        let windows = app.windows.containing(.button, identifier: "task.header.back")
        let owner = windows.firstMatch
        let editors = taskMessageEditors(in: owner)
        let field = editors.firstMatch
        let initial = try XCTUnwrap(try? field.snapshot(), "Missing the original task editor before \(checkpoint).")
        dismissDevelopmentNotice(overlapping: initial.frame, beforeConnectionInput: false)
        var previous: CGRect?
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard windows.count == 1, self.taskMessageEditors.count == 1, editors.count == 1,
                  let header = try? owner.descendants(matching: .any).matching(identifier: "task.header.title").element.snapshot(),
                  header.label == title, let bounds = try? owner.snapshot().frame,
                  let frame = try? field.snapshot().frame, !frame.isEmpty, bounds.contains(frame),
                  field.isEnabled, field.isHittable else {
                previous = nil
                return false
            }
            defer { previous = frame }
            return previous == frame
        }, object: nil)
        guard XCTWaiter.wait(for: [stable], timeout: 10) == .completed else {
            XCTFail("No stable task editor before \(checkpoint). windows=\(windows.count), editors=\(editors.count).")
            return
        }
        if requireClosedKeyboard {
            XCTAssertFalse(app.keyboards.firstMatch.exists, "The keyboard must remain closed until the first tap.")
        }
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        reportCheckpoint("\(checkpoint)-editor-tapped")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10),
                      "The original task keyboard did not open after the \(checkpoint) editor tap.")
        reportCheckpoint("\(checkpoint)-keyboard-visible")
    }

    private func waitForTaskRead(_ title: String, composer: XCUIElement? = nil, timeout: TimeInterval,
                                 file: StaticString = #filePath, line: UInt = #line) {
        let header = app.descendants(matching: .any).matching(identifier: "task.header.title").firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard header.exists, header.label == title else { return false }
            guard let composer else { return true }
            return self.taskMessageEditors.count == 1 && composer.exists && composer.isEnabled
        }, object: nil)
        if XCTWaiter.wait(for: [ready], timeout: timeout) != .completed {
            // Report only control states. Do not copy the title or draft into the log.
            let matched = header.exists && header.label == title
            let loading = header.exists && header.label == "Loading…"
            let identityRetry = app.buttons["task.partner-read.retry"].firstMatch.exists
            let roleRetry = app.buttons["task.header-role.retry"].firstMatch.exists
            let editorReady = composer.map { $0.exists && $0.isEnabled } ?? true
            let editors = taskMessageEditors.count
            let webViews = app.webViews.count
            let textViews = app.webViews.textViews.count
            let fields = app.webViews.textFields.count
            XCTFail("Task did not open. titleMatched=\(matched), loading=\(loading), identityRetry=\(identityRetry), roleRetry=\(roleRetry), editorReady=\(editorReady), editors=\(editors), webViews=\(webViews), textViews=\(textViews), fields=\(fields)", file: file, line: line)
        }
    }

    private func positionWallpaperSample(_ code: XCUIElement, centerForReading: Bool) {
        let timeline = activeTaskTimeline("Original workspace PDF task")
        let table = app.staticTexts["GRANITE"].firstMatch
        let quote = app.staticTexts["QUARRY"].firstMatch
        let trailingSample = ["Basalt", "Birch", "COBALT"].map { app.staticTexts[$0].firstMatch }
        // A restored list can start at the previous PDF turn with the entire
        // reply outside the native accessibility viewport. Scroll from a known
        // earlier row only, and still require the real code to become hittable.
        func dragMargin(_ offset: CGFloat, in viewport: CGRect) {
            let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.06, dy: offset > 0 ? 0.3 : 0.7))
            let distance = max(-0.4 * viewport.height, min(0.4 * viewport.height, offset))
            let end = start.withOffset(CGVector(dx: 0, dy: distance))
            start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        let earlier = ["Show the original Workspace PDF.", "Show the wallpaper reading sample"].map { app.staticTexts[$0].firstMatch }
        let history = app.buttons["Load earlier history"].firstMatch
        // WebKit can retain an offscreen code node while the native table is
        // visible. Asking XCTest for that node's activation point fails the
        // test before the next drag. Locate rows geometrically first.
        func visibleFrame(_ element: XCUIElement, in viewport: CGRect) -> CGRect? {
            guard element.exists else { return nil }
            let frame = element.frame
            guard !frame.isEmpty, viewport.contains(CGPoint(x: frame.midX, y: frame.midY)) else { return nil }
            return frame
        }
        func advanceFromEarlierTurn(in viewport: CGRect) -> Bool {
            // A margin drag can leave the list pinned at the PDF prompt.
            // Use the native list gesture while the earlier turn is on screen.
            guard ([history] + earlier).contains(where: { visibleFrame($0, in: viewport) != nil && $0.isHittable }) else { return false }
            reportCheckpoint("wallpaper-earlier-prompt-visible")
            timeline.swipeUp(velocity: .slow)
            return true
        }
        func returnFromSampleTail(in viewport: CGRect) -> Bool {
            // After sending, the timeline can follow the final run events.
            // The table's last row is then visible without its header, while
            // WebKit can still report an offscreen code node at a stale offset.
            for marker in trailingSample {
                guard let frame = visibleFrame(marker, in: viewport) else { continue }
                reportCheckpoint("wallpaper-sample-tail-visible")
                let offset = viewport.minY + viewport.height * 0.60 - frame.midY
                dragMargin(max(0.18 * viewport.height, offset), in: viewport)
                return true
            }
            return false
        }
        let sampleLoaded = {
            let viewport = timeline.frame
            return (code.exists && !code.frame.isEmpty) || visibleFrame(table, in: viewport) != nil || visibleFrame(quote, in: viewport) != nil
        }
        for _ in 0..<4 {
            let viewport = timeline.frame
            guard !viewport.isEmpty, !sampleLoaded() else { break }
            guard returnFromSampleTail(in: viewport) || advanceFromEarlierTurn(in: viewport) else { break }
        }
        let sample = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in sampleLoaded() }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [sample], timeout: 25), .completed,
                       "The paired task must load its original wallpaper sample.")
        for _ in 0..<8 {
            let viewport = timeline.frame
            guard !viewport.isEmpty else { break }
            let offset: CGFloat
            if let frame = visibleFrame(code, in: viewport), code.isHittable {
                if !centerForReading { break }
                offset = viewport.minY + viewport.height * 0.30 - frame.midY
                if abs(offset) < viewport.height * 0.05 { break }
            } else if let frame = visibleFrame(quote, in: viewport), quote.isHittable {
                // The code follows the quote. A visible table below it does
                // not mean we have scrolled past the code while WebKit paints.
                offset = viewport.minY + viewport.height * 0.15 - frame.midY
                if abs(offset) < viewport.height * 0.05 { break }
            } else if visibleFrame(table, in: viewport) != nil && table.isHittable {
                offset = 0.30 * viewport.height
            } else if returnFromSampleTail(in: viewport) || advanceFromEarlierTurn(in: viewport) {
                continue
            } else if code.exists && !code.frame.isEmpty {
                offset = viewport.minY + viewport.height * 0.30 - code.frame.midY
            } else { break }
            dragMargin(offset, in: viewport)
        }
        let positioned = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            visibleFrame(code, in: timeline.frame) != nil && code.isHittable
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [positioned], timeout: 25), .completed,
                       "The original CEDAR code must be inside the paired timeline and hittable.")
    }

    private func captureWallpaperFrame(_ name: String, checkReading: Bool,
                                       terms: [String] = ["QUARRY", "CEDAR", "GRANITE", "COBALT"]) throws {
        // Wait on the painted letters as the formula lives in a separate, asynchronous WebView.
        for _ in 0..<8 {
            let frame = app.screenshot()
            guard let image = frame.image.cgImage else { continue }
            if checkReading {
                let request = VNRecognizeTextRequest()
                request.recognitionLanguages = ["en-US"]
                request.usesLanguageCorrection = false
                try VNImageRequestHandler(cgImage: image).perform([request])
                let words = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
                    .flatMap { $0.uppercased().split(whereSeparator: { !$0.isLetter }) }.map(String.init)
                if !terms.allSatisfy(words.contains) {
                    Thread.sleep(forTimeInterval: 0.25)
                    continue
                }
            }
            let attachment = XCTAttachment(screenshot: frame)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
            reportCheckpoint(name)
            return
        }
        screenshot(name + "-error", reportProgress: false)
        XCTFail("The required words \(terms) did not paint on a single native frame at \(name).")
    }

    private func checkNarrowPartnerDirectory(returningTo task: XCUIElement) {
        let menu = app.buttons["Open menu"].firstMatch
        wait(menu, "exists == true AND hittable == true")
        tap(menu, atCenter: true)
        let open = app.buttons["Partners"].firstMatch
        wait(open, "exists == true AND hittable == true")
        tap(open, atCenter: true)

        let subtitle = app.staticTexts["Long-lived collaborators on this Joko node"].firstMatch
        XCTAssertTrue(subtitle.waitForExistence(timeout: 15))
        let heading = app.staticTexts["Partners"].firstMatch
        XCTAssertTrue(heading.exists)
        let window = app.windows.firstMatch.frame
        XCTAssertEqual(window.width, 390, accuracy: 0.5)
        let bounds = window.insetBy(dx: -1, dy: -1)
        XCTAssertTrue(bounds.contains(heading.frame))
        XCTAssertTrue(bounds.contains(subtitle.frame))
        var rows = Set<Int>()
        for label in ["Group conversations", "Partner identities", "Refresh", "Invite Partner"] {
            let action = app.buttons[label].firstMatch
            guard action.waitForExistence(timeout: 10) else {
                XCTFail("Missing Partner directory action: \(label)")
                continue
            }
            let frame = action.frame
            guard !frame.isEmpty && frame.minY.isFinite else {
                XCTFail("Invalid Partner directory action frame: \(label)")
                continue
            }
            XCTAssertTrue(bounds.contains(frame))
            XCTAssertGreaterThanOrEqual(frame.minY, subtitle.frame.maxY - 1)
            rows.insert(Int(frame.minY.rounded()))
        }
        XCTAssertGreaterThan(rows.count, 1)
        screenshot("11-partner-directory-390")

        let backControls = app.buttons.matching(identifier: "partnerDirectory.back")
        let back = backControls.firstMatch
        wait(back, "exists == true AND enabled == true AND hittable == true")
        XCTAssertEqual(backControls.count, 1, "The Partner directory must expose one Back action.")
        back.tap()
        reportCheckpoint("11-partner-directory-back-tapped")

        let homeRestored = NSPredicate { _, _ in
            !back.exists && task.exists && task.isEnabled && task.isHittable
        }
        if XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: homeRestored, object: nil)], timeout: 5) != .completed {
            if !task.exists, subtitle.exists, back.exists, back.isEnabled, back.isHittable, backControls.count == 1 {
                // Retry navigation only while the original directory still owns the same Back control.
                let window = app.windows.firstMatch
                let bounds = window.frame
                let frame = back.frame
                XCTAssertTrue(bounds.contains(frame) && !frame.isEmpty, "The Partner directory Back action must be inside the app window.")
                window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                    dx: frame.midX - bounds.minX, dy: frame.midY - bounds.minY)).tap()
                reportCheckpoint("11-partner-directory-back-retapped")
            }
            let restored = XCTNSPredicateExpectation(predicate: homeRestored, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 15), .completed,
                           "Partner directory Back must return to the original task on Home. Directory visible: \(back.exists), task exists: \(task.exists).")
        }
        reportCheckpoint("11-partner-directory-home-restored")
    }

    // A missed WKWebView switch tap leaves the prior tab positively selected.
    // Only that exact, unchanged selection permits another tap before input.
    private func confirmConnectionTab(_ label: String, from previous: String, checkpoint: String) throws {
        let target = tab(label)
        let selected = tabQuery(label).matching(NSPredicate(format: "value == %@", "1")).firstMatch
        if !selected.waitForExistence(timeout: 5), tab(previous).value as? String == "1",
           target.isEnabled, target.isHittable {
            let window = app.windows.firstMatch
            waitForStableLayout(target, in: window, requireButton: true)
            let frame = target.frame
            let bounds = window.frame
            if app.state == .runningForeground, tabQuery(label).count == 1, tabQuery(previous).count == 1,
               !selected.exists, tab(previous).value as? String == "1", target.isEnabled, target.isHittable,
               !frame.isEmpty, bounds.contains(frame), target.frame == frame {
                reportCheckpoint(checkpoint)
                window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                    dx: frame.midX - bounds.minX, dy: frame.midY - bounds.minY)).tap()
            }
        }
        guard selected.waitForExistence(timeout: 10) else {
            try recordPreInputSetupFailure(launchArguments: ownedLaunchArguments)
            XCTFail("The real \(label) switch must become selected.")
            return
        }
    }

    private func offlineReceipt(_ phase: String, timeout: TimeInterval = 20) throws -> [String: String] {
        let receipt = try XCTUnwrap(pdfFixtureInput("ci-computer/" + phase, method: "POST", timeout: timeout))
        XCTAssertEqual(receipt["verified"], "true", "The original pairing did not confirm " + phase)
        return receipt
    }

    private func openOfflineForm(_ phase: String) throws -> (String, String, String) {
        let inputs = try offlineReceipt(phase)
        let origin = try XCTUnwrap(inputs["origin"])
        let other = try XCTUnwrap(inputs["other"])
        XCTAssertNotEqual(origin, other)
        tap(tab("Saved nodes"), atCenter: true)
        wait(button("Recheck"), "exists == true")
        // Both profiles are real and their order changes after connecting.
        // Each profile article renders one address and one Connect button.
        let addresses = connectionPage.staticTexts.matching(NSPredicate(format: "label IN %@", [origin, other]))
        let actions = connectionPage.buttons.matching(NSPredicate(format: "label == %@", "Connect"))
        wait(connectionPage.staticTexts[origin].firstMatch, "exists == true")
        wait(connectionPage.staticTexts[other].firstMatch, "exists == true")
        let labels = addresses.allElementsBoundByIndex.map { $0.label }
        XCTAssertEqual(Set(labels), Set([origin, other]))
        XCTAssertEqual(labels.count, 2)
        XCTAssertEqual(actions.count, 2)
        let connect = actions.element(boundBy: try XCTUnwrap(labels.firstIndex(of: origin)))
        wait(connect, "exists == true AND enabled == true", timeout: 25)
        XCTAssertEqual(addresses.allElementsBoundByIndex.map { $0.label }, labels)
        tap(connect, atCenter: true)
        wait(app.staticTexts["This Joko node is offline"].firstMatch, "exists == true", timeout: 40)
        tapPresentedButton(app.buttons.matching(NSPredicate(format: "label == %@ OR label == %@", "New task", "New")).firstMatch)
        wait(app.scrollViews["newTask.form"].firstMatch, "exists == true")
        return (try XCTUnwrap(inputs["project"]), try XCTUnwrap(inputs["title"]), try XCTUnwrap(inputs["text"]))
    }

    private func exposeOfflineControl(_ element: XCUIElement) {
        let form = app.scrollViews["newTask.form"].firstMatch
        let keyboard = app.keyboards.firstMatch
        for _ in 0..<12 {
            let top = max(form.frame.minY, app.frame.minY) + 10
            let bottom = min(form.frame.maxY, keyboard.exists ? keyboard.frame.minY : app.frame.maxY) - 10
            let exists = element.exists
            if exists && element.isHittable && element.frame.minY >= top && element.frame.maxY <= bottom { break }
            let upward = !exists || element.frame.midY > (top + bottom) / 2
            let x = app.frame.width * 0.1
            func point(_ amount: CGFloat) -> XCUICoordinate {
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: top + (bottom - top) * amount))
            }
            point(upward ? 0.8 : 0.2).press(forDuration: 0.08, thenDragTo: point(upward ? 0.2 : 0.8),
                                           withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        waitForStableLayout(element)
        XCTAssertTrue(element.isHittable)
        if keyboard.exists { XCTAssertLessThanOrEqual(element.frame.maxY, keyboard.frame.minY) }
    }

    private func verifyOfflineQueue(_ title: String, phase: String, frame: String) throws {
        let form = app.scrollViews["newTask.form"].firstMatch
        let row = form.staticTexts.matching(NSPredicate(format: "label == %@", title))
        wait(row.firstMatch, "exists == true", timeout: 20)
        XCTAssertEqual(row.count, 1)
        exposeOfflineControl(row.firstMatch)
        let waiting = form.staticTexts["Waiting for the original node"].firstMatch
        wait(waiting, "exists == true AND hittable == true")
        XCTAssertTrue(form.staticTexts["Queued new tasks"].firstMatch.exists)
        screenshot(frame, reportProgress: false)
        _ = try offlineReceipt(phase)
    }

    func testQueueOfflineTask() throws {
        let (project, title, text) = try openOfflineForm("offline-queue")
        let choice = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", project)).firstMatch
        wait(choice, "exists == true AND enabled == true", timeout: 25)
        exposeOfflineControl(choice)
        if !choice.isSelected { tapPresentedButton(choice) }
        wait(choice, "selected == true")
        let name = app.textFields["Task name"].firstMatch
        exposeOfflineControl(name)
        tapPresentedButton(name)
        wait(app.keyboards.firstMatch, "exists == true")
        name.typeText(title)
        wait(name, "value == '\(title)'")
        let editor = app.webViews.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND (elementType == %d OR elementType == %d)", "First message",
            XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue)).firstMatch
        exposeOfflineControl(editor)
        tapPresentedButton(editor)
        wait(app.keyboards.firstMatch, "exists == true")
        editor.typeText(text)
        wait(editor, "value == '\(text)'")
        let submit = app.buttons["newTask.submit"].firstMatch
        wait(submit, "exists == true AND enabled == true AND label == 'Queue new task'")
        exposeOfflineControl(submit)
        tapPresentedButton(submit)
        try verifyOfflineQueue(title, phase: "offline-queued", frame: "offline-creation-queued")
    }

    func testResumeOfflineTask() throws {
        let (_, title, text) = try openOfflineForm("offline-reopen")
        try verifyOfflineQueue(title, phase: "offline-reopened", frame: "offline-creation-reopened")
        tapPresentedButton(app.buttons["Back to Tasks"].firstMatch)
        let retry = app.buttons["Retry"].firstMatch
        if retry.exists && retry.isEnabled && retry.isHittable { tapPresentedButton(retry) }
        _ = try offlineReceipt("offline-sent", timeout: 50)
        let task = app.buttons.matching(NSPredicate(format: "label == %@", "Open task " + title))
        wait(task.firstMatch, "exists == true AND hittable == true", timeout: 25)
        XCTAssertEqual(task.count, 1)
        tapPresentedButton(task.firstMatch)
        let timeline = activeTaskTimeline(title)
        let input = timeline.staticTexts[text].firstMatch
        wait(input, "exists == true AND hittable == true", timeout: 20)
        screenshot("offline-creation-original-input", reportProgress: false)
        _ = try offlineReceipt("offline-read")
    }

    func testConnectionPageInteractions() throws {
        screenshot("01-connection-page")
        let saved = tab("Saved nodes")
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.app.state == .runningForeground && saved.exists && saved.isEnabled && saved.isHittable
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: 10) == .completed else {
            try recordPreInputSetupFailure(launchArguments: ownedLaunchArguments)
            XCTFail("The reopened connection page must enable the Saved nodes switch.")
            return
        }
        tap(saved, beforeConnectionInput: true)
        try confirmConnectionTab("Saved nodes", from: "Nearby", checkpoint: "01-saved-nodes-retapped")
        let savedNodesVisible = connectionPage.staticTexts["Connect a Joko node to begin."].firstMatch.waitForExistence(timeout: 10)
        if !savedNodesVisible { try? recordPreInputSetupFailure(launchArguments: ownedLaunchArguments) }
        XCTAssertTrue(savedNodesVisible, "The real Saved nodes tab did not activate.")
        screenshot("02-saved-nodes")
        tap(tab("Nearby"), atCenter: true, beforeConnectionInput: true)
        try confirmConnectionTab("Nearby", from: "Saved nodes", checkpoint: "02-nearby-retapped")
        XCTAssertTrue(connectionPage.staticTexts["Nearby Joko nodes"].firstMatch.waitForExistence(timeout: 10),
                      "The selected Nearby tab must show its original list.")
        screenshot("03-nearby")
        tap(tab("Add Joko node"), atCenter: true)
        tap(connectionPage.buttons["Manual configuration"].firstMatch, atCenter: true)
        let address = connectionPage.textFields["Joko node address"].firstMatch
        let addressExists = address.waitForExistence(timeout: 10)
        if !addressExists { try? recordPreInputSetupFailure(launchArguments: ownedLaunchArguments, stage: "pre-input-address") }
        XCTAssertTrue(addressExists)
        guard addressExists else { return }
        let webRtc = connectionPage.switches["WebRTC"].firstMatch
        XCTAssertTrue(webRtc.waitForExistence(timeout: 10))
        if sdkRuntime == "http-connect-native" {
            wait(webRtc, "enabled == false")
            XCTAssertFalse(webRtc.isEnabled, "An unselected WebRTC runtime must remain unavailable.")
            screenshot("04-webrtc-unavailable")
        } else {
            tap(webRtc)
            wait(webRtc, "value == '1'")
            XCTAssertEqual(webRtc.value as? String, "1")
            screenshot("04-webrtc-mode")
        }
        let https = connectionPage.switches["HTTPS / WSS"].firstMatch
        tap(https)
        wait(https, "value == '1'")
        XCTAssertEqual(https.value as? String, "1")
        reportCheckpoint("04-https-selected")
        let inspect = button("Check node identity")
        replace(address, with: "not-an-address", traceFirstAddressEntry: true)
        reportCheckpoint("04-address-value-observed")
        wait(inspect, "enabled == false")
        XCTAssertTrue(button("Request pairing").exists)
        XCTAssertTrue(button("Pair this device").exists)
        XCTAssertFalse(button("Request pairing").isEnabled)
        XCTAssertFalse(button("Pair this device").isEnabled)
        screenshot("04-invalid-address")

        let port = try XCTUnwrap(ProcessInfo.processInfo.environment["JOKO_CI_PROBE_PORT"])
        let origin = "http://127.0.0.1:\(port)"
        replace(address, with: origin)
        wait(inspect, "enabled == true")
        tap(inspect)
        let error = connectionPage.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "CI local identity probe unavailable")).firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 15), "The real transport error must be visible.")
        wait(inspect, "enabled == true")
        waitForStableLayout(error)
        screenshot("05-local-identity-error")

        // The second local request stays pending until its real Cancel action.
        tap(inspect)
        let cancel = button("Cancel")
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        try waitForPendingRequest(port)
        XCTAssertFalse(tab("Add Joko node").isEnabled)
        screenshot("06-inspection-pending")
        tap(cancel)
        wait(inspect, "enabled == true")
        wait(cancel, "exists == false")
        XCTAssertEqual(address.value as? String, origin)
        XCTAssertFalse(button("Request pairing").isEnabled)
        screenshot("07-cancelled-draft-retained")

        tap(tab("Saved nodes"), atCenter: true)
        XCTAssertFalse(address.exists, "Leaving Add must remove its active form.")
        tap(tab("Add Joko node"), atCenter: true)
        XCTAssertTrue(address.waitForExistence(timeout: 10))
        XCTAssertEqual(address.value as? String, origin, "Mode changes must preserve the address draft.")
        screenshot("08-returned-address-draft")

        tap(button("Theme: Dark"))
        wait(button("Theme: Light"), "exists == true AND enabled == true")
        XCTAssertEqual(address.value as? String, origin, "Theme changes must preserve the address draft.")
        screenshot("09-dark-theme")
        tap(button("Theme: Light"))
        wait(button("Theme: Dark"), "exists == true AND enabled == true")
        XCTAssertEqual(address.value as? String, origin, "Theme changes must preserve the address draft.")
        screenshot("10-light-theme")
        if sdkRuntime == "http-connect-native" {
            // A fixed reserved-domain invitation verifies the delivered native
            // binding and configuration UI. Do not dispatch a proxy request.
            let invitation: [String: Any] = ["version": 1, "origin": "https://connect-node.example",
                "endpointPublicKey": "ed25519:" + String(repeating: "a", count: 64),
                "endpointTransport": ["kind": "http-connect", "proxyOrigin": "https://proxy.example", "authority": "connect-node.example:443"]]
            let text = String(data: try JSONSerialization.data(withJSONObject: invitation, options: [.sortedKeys, .withoutEscapingSlashes]), encoding: .utf8)!
            let trusted = connectionPage.textViews["Trusted node invitation or public key"].firstMatch
            XCTAssertTrue(trusted.waitForExistence(timeout: 10))
            replace(trusted, with: text, knownPublicInvitation: true)
            let helpText = "This invitation uses an HTTP CONNECT proxy. The node public key still verifies the encrypted application connection. Use a Desktop or Mobile build with its native connection binding."
            let help = connectionPage.staticTexts.matching(NSPredicate(format: "label == %@", helpText)).firstMatch
            XCTAssertTrue(help.waitForExistence(timeout: 10))
            wait(inspect, "enabled == true")
            XCTAssertEqual(address.value as? String, "https://connect-node.example")
            XCTAssertFalse(button("Create this device's iroh relay identity").exists)
            XCTAssertEqual(connectionPage.descendants(matching: .any).matching(identifier: "iroh connection mode").count, 0)
            let unavailableText = "This connection requires a native binding included in a Desktop or Mobile build. An ordinary browser cannot open this proxy connection."
            XCTAssertFalse(connectionPage.staticTexts.matching(NSPredicate(format: "label == %@", unavailableText)).firstMatch.exists)
            screenshot("11-http-connect-invitation")
        }
        if sdkRuntime == "relay", let pdf = try pdfFixtureInput("ci-pdf-fixture") {
            try copyOriginalWorkspacePdf(pdf)
        }
        XCTAssertEqual(app.state, .runningForeground)
    }
}
