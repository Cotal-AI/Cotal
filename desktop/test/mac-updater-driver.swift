import AppKit
import ApplicationServices
import Darwin

// Native AX/CG observation patterned after desktop/e2e/macos-driver.swift at ea03532fe4.
func fail(_ text: String) -> Never { fputs("updater proof: \(text)\n", stderr); exit(1) }
func output(_ value: Any) { let bytes = try! JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]); print(String(data: bytes, encoding: .utf8)!) }
guard CommandLine.arguments.count >= 3 else { fail("expected app path and operation") }
let path = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL.path
let operation = CommandLine.arguments[2]
let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: "ai.cotal.desktop").filter { $0.bundleURL?.standardizedFileURL.path == path && !$0.isTerminated }
guard candidates.count == 1 else { fail("expected one running owned app, found \(candidates.count)") }
let running = candidates[0]
let pid = running.processIdentifier
#if DESKTOP_DIAGNOSTICS
let environment = ProcessInfo.processInfo.environment
guard operation == "describe" || environment["FIXTURE_APP_PID"] == String(pid),
      environment["RUNNER_ENVIRONMENT"] == "github-hosted", let temp = environment["RUNNER_TEMP"], temp.hasPrefix("/"),
      URL(fileURLWithPath: path).resolvingSymlinksInPath().path.hasPrefix(URL(fileURLWithPath: temp).resolvingSymlinksInPath().path + "/")
else { fail("expected the original disposable picker fixture") }
#endif
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 5)
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? { var value: CFTypeRef?; return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil }
func children(_ element: AXUIElement) -> [AXUIElement] { (attribute(element, "AXChildren") as? [AXUIElement]) ?? [] }
func text(_ element: AXUIElement) -> String {
    for name in ["AXValue", "AXTitle", "AXDescription"] {
        if let value = attribute(element, name) as? String, !value.isEmpty { return value }
    }
    return children(element).map(text).filter { !$0.isEmpty }.joined(separator: " ")
}
func nodes(_ element: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
    guard depth < 40 else { fail("AX depth exceeded") }
    return [element] + children(element).flatMap { nodes($0, depth + 1) }
}
func bounds(_ element: AXUIElement) -> CGRect? {
    guard let p = attribute(element, "AXPosition"), let s = attribute(element, "AXSize"),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}
func containsElement(_ root: AXUIElement, _ target: AXUIElement, _ depth: Int = 0) -> Bool {
    guard depth < 40 else { return false }
    if CFEqual(root, target) { return true }
    return children(root).contains { containsElement($0, target, depth + 1) }
}
func clickBounds(_ element: AXUIElement) -> [String: Any] {
    guard let rect = bounds(element), rect.width > 0, rect.height > 0 else { fail("control bounds unavailable") }
    _ = running.activate(options: [.activateIgnoringOtherApps])
    Thread.sleep(forTimeInterval: 0.15)
    guard let currentRect = bounds(element), currentRect.width > 0, currentRect.height > 0 else { fail("control bounds unavailable after activation") }
    let point = CGPoint(x: currentRect.midX, y: currentRect.midY)
    var hit: AXUIElement?
    let hitResult = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit)
    guard hitResult == .success, let target = hit else { fail("cannot hit-test control (\(hitResult.rawValue))") }
    var owner: pid_t = 0
    let ownerResult = AXUIElementGetPid(target, &owner)
    guard ownerResult == .success, owner == pid else { fail("control is obscured by another process (pid=\(owner), err=\(ownerResult.rawValue))") }
    guard containsElement(element, target) else { fail("hit test did not select target element or its child") }
    for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left) else { fail("cannot create mouse event") }
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.1)
    }
    return [
        "method": "click", "pid": pid,
        "role": attribute(element, "AXRole") as? String ?? "",
        "id": attribute(element, "AXDOMIdentifier") as? String ?? "",
        "title": text(element),
        "x": point.x, "y": point.y,
        "hitPid": owner, "owned": true, "targetOrChild": true,
        "hitRole": attribute(target, "AXRole") as? String ?? "",
        "hitId": attribute(target, "AXDOMIdentifier") as? String ?? "",
    ]
}
func visible() -> Bool {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
    return windows.contains { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
}
func element(_ id: String) -> AXUIElement {
    guard AXIsProcessTrusted() else { fail("Accessibility permission is required") }
    let matches = nodes(app).filter { (attribute($0, "AXDOMIdentifier") as? String) == id }
    guard matches.count == 1 else { fail("expected unique DOM id \(id), found \(matches.count)") }
    return matches[0]
}
func press(_ element: AXUIElement) -> [String: Any] {
    guard attribute(element, "AXEnabled") as? Bool == true else { fail("control is not enabled") }
    if AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
        return [
            "method": "press", "pid": pid,
            "role": attribute(element, "AXRole") as? String ?? "",
            "id": attribute(element, "AXDOMIdentifier") as? String ?? "",
            "title": text(element),
        ]
    }
    return clickBounds(element)
}
switch operation {
case "describe":
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
    let authorization = windows.contains { ($0[kCGWindowOwnerName as String] as? String) == "SecurityAgent" && ($0[kCGWindowLayer as String] as? Int) == 0 }
    output(["pid": pid, "visible": visible(), "path": path, "activation": running.activationPolicy.rawValue, "authorizationPrompt": authorization])
case "text":
    guard CommandLine.arguments.count == 4 else { fail("missing DOM id") }
    output(text(element(CommandLine.arguments[3])))
#if DESKTOP_DIAGNOSTICS
case "enabled":
    guard CommandLine.arguments.count == 4 else { fail("missing DOM id") }
    guard let enabled = attribute(element(CommandLine.arguments[3]), "AXEnabled") as? Bool else { fail("AXEnabled unavailable") }
    output(enabled)
case "open-space-picker":
    // A synchronous AXPress can wait for the menu to close. Use one owned, hit-tested click.
    let picker = element("space")
    guard attribute(picker, "AXEnabled") as? Bool == true else { fail("space picker disabled") }
    output(clickBounds(picker))
case "select-research":
    // WebKit ignores the DOM menu-list popup on macOS. Hit-test the owned AppKit popup,
    // then use its accessibility children, never a guessed item coordinate.
    guard let anchor = bounds(element("space")), anchor.height > 0,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { fail("space picker bounds unavailable") }
    var menus: [AXUIElement] = []
    for window in windows where window[kCGWindowOwnerPID as String] as? pid_t == pid {
        guard let layer = window[kCGWindowLayer as String] as? Int, layer > 0,
              let frame = window[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: frame as CFDictionary),
              rect.intersects(anchor.insetBy(dx: 0, dy: -anchor.height)) else { continue }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(rect.midX), Float(rect.midY), &hit) == .success else { continue }
        for _ in 0..<40 {
            guard let node = hit else { break }
            if attribute(node, "AXRole") as? String == "AXMenu" {
                if !menus.contains(where: { CFEqual($0, node) }) { menus.append(node) }
                break
            }
            guard let parent = attribute(node, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
            hit = (parent as! AXUIElement)
        }
    }
    guard menus.count == 1, let items = attribute(menus[0], "AXChildren") as? [AXUIElement] else { fail("no unique readable space menu") }
    var choices: [String: Bool] = [:]
    var target: AXUIElement?
    for item in items {
        var owner: pid_t = 0
        guard AXUIElementGetPid(item, &owner) == .success, owner == pid,
              attribute(item, "AXRole") as? String == "AXMenuItem",
              let title = attribute(item, "AXTitle") as? String, ["Choose a space", "Acme team", "Research"].contains(title),
              choices[title] == nil, let enabled = attribute(item, "AXEnabled") as? Bool else { fail("unexpected or unreadable space option") }
        choices[title] = enabled
        if title == "Research" { target = item }
    }
    guard choices["Choose a space"] != nil, choices["Acme team"] != true, choices["Research"] == true,
          let research = target else { fail("space menu did not offer only the new space") }
    guard AXUIElementPerformAction(research, kAXPressAction as CFString) == .success else { fail("Research selection not confirmed") }
    output(["pid": pid, "options": choices] as [String: Any])
#endif
case "click":
    guard CommandLine.arguments.count == 4 else { fail("missing DOM id") }
    output(press(element(CommandLine.arguments[3])))
case "close":
    guard AXIsProcessTrusted() else { fail("Accessibility permission is required") }
    for _ in 0..<2 {
        if !visible() { break }
        let windows = attribute(app, "AXWindows") as? [AXUIElement] ?? []
        guard windows.count == 1, let button = attribute(windows[0], "AXCloseButton"), CFGetTypeID(button) == AXUIElementGetTypeID() else { fail("no unique owned close button") }
        guard AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success else { fail("native close failed") }
        Thread.sleep(forTimeInterval: 1)
    }
    output(["pid": pid, "visible": visible()])
case "settings":
    guard AXIsProcessTrusted() else { fail("Accessibility permission is required") }
    let bars = attribute(app, "AXExtrasMenuBar").map { [$0 as! AXUIElement] } ?? []
    guard bars.count == 1 else { fail("no unique extras bar") }
    let extras = children(bars[0]).filter { attribute($0, "AXRole") as? String == "AXMenuBarItem" }
    guard extras.count == 1 else { fail("no unique status item") }
    var extraAction = press(extras[0]); Thread.sleep(forTimeInterval: 0.2)
    var items = nodes(bars[0]).filter { attribute($0, "AXRole") as? String == "AXMenuItem" && text($0) == "Settings…" }
    if items.count != 1 { extraAction = clickBounds(extras[0]); Thread.sleep(forTimeInterval: 0.2); items = nodes(bars[0]).filter { attribute($0, "AXRole") as? String == "AXMenuItem" && text($0) == "Settings…" } }
    guard items.count == 1 else { fail("no unique Settings menu") }
    guard AXUIElementPerformAction(items[0], kAXPressAction as CFString) == .success else { fail("native menu action failed") }
    output(["operation": "settings", "pid": pid, "extra": extraAction, "menuItem": ["method": "press", "pid": pid, "role": "AXMenuItem", "title": text(items[0])]])
case "quit": guard running.terminate() else { fail("native terminate request refused") }; output(true)
case "dump":
    output(["pid": pid, "nodes": nodes(app).map { ["id": attribute($0, "AXDOMIdentifier") as? String ?? "", "text": text($0), "role": attribute($0, "AXRole") as? String ?? ""] }])
default: fail("unsupported operation")
}
