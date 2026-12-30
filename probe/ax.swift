// Trial: what is on the app's window, read through the system's accessibility interface. One line of JSON per change.
import Cocoa
import ApplicationServices
func get(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var v: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil }
func text(_ e: AXUIElement, _ n: String) -> String { (get(e, n) as? String) ?? "" }
func out(_ o: [String: Any]) { if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) { FileHandle.standardOutput.write(d); FileHandle.standardOutput.write("\n".data(using: .utf8)!) } }
let begun = Date(), seconds = Double(CommandLine.arguments[1])!
out(["trusted": AXIsProcessTrusted()])
var last = ""
while Date().timeIntervalSince(begun) < seconds {
  autoreleasepool {
    var state: [String: Any] = ["app": 0, "windows": 0]
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "ai.cotal.desktop").first(where: { !$0.isTerminated }) {
      state["app"] = Int(app.processIdentifier)
      let root = AXUIElementCreateApplication(app.processIdentifier); AXUIElementSetMessagingTimeout(root, 2)
      let windows = (get(root, kAXWindowsAttribute) as? [AXUIElement]) ?? []; state["windows"] = windows.count
      var words: [String] = [], buttons: [String] = [], left = 3000
      func walk(_ e: AXUIElement, _ depth: Int) {
        left -= 1; if left < 0 || depth > 60 { return }
        let role = text(e, kAXRoleAttribute)
        if role == "AXButton" || role == "AXSwitch" || role == "AXCheckBox" || role == "AXLink" { let t = [text(e, kAXTitleAttribute), text(e, kAXDescriptionAttribute)].first { !$0.isEmpty } ?? "(\(text(e, kAXSubroleAttribute)))"; buttons.append(t) }
        if role == "AXStaticText" { let t = text(e, kAXValueAttribute); if !t.isEmpty { words.append(t) } }
        for c in (get(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { walk(c, depth + 1) }
      }
      for w in windows { walk(w, 0) }
      state["words"] = words.joined(separator: " · "); state["buttons"] = buttons.joined(separator: " · ")
    }
    let d = try! JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), now = String(data: d, encoding: .utf8)!
    if now != last { last = now; state["at"] = Int(Date().timeIntervalSince1970 * 1000); out(state) }
  }
  usleep(150_000)
}
