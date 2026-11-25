import Foundation
import ApplicationServices
import AppKit

struct RunningAppInfo: Codable {
    let bundleId: String
    let name: String
    let pid: Int32
    let bundlePath: String?
}

struct AXNodeInfo: Codable {
    let role: String
    let subrole: String?
    let title: String?
    let descriptionText: String?
    let identifier: String?
    let valuePreview: String?
    let actions: [String]
    let selectorPath: String
    let children: [AXNodeInfo]
}

struct AXSnapshotEntry: Codable {
    let role: String
    let subrole: String?
    let title: String?
    let descriptionText: String?
    let identifier: String?
    let enabled: Bool?
    let actions: [String]
    let selectorPath: String
}

struct AXTextEntry: Codable {
    let role: String
    let title: String?
    let value: String
    let selectorPath: String
}

struct AXMenuEntry: Codable {
    let path: String
    let title: String
    let enabled: Bool
    let shortcut: String?
}

struct AXWindowInfo: Codable {
    let index: Int
    let title: String?
    let minimized: Bool
    let main: Bool
    let x: Double?
    let y: Double?
    let width: Double?
    let height: Double?
}

struct CommandResponse<T: Codable>: Codable {
    let ok: Bool
    let error: String?
    let data: T?
}

func printJSON<T: Codable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"ok\":false,\"error\":\"Failed to encode JSON\"}")
    }
}

func getAttribute(_ element: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
    return err == .success ? value : nil
}

func getAttrString(_ element: AXUIElement, _ attr: String, limit: Int? = 160) -> String? {
    guard let unwrapped = getAttribute(element, attr) else { return nil }
    if let str = unwrapped as? String {
        return str.isEmpty ? nil : limit.map { String(str.prefix($0)) } ?? str
    }
    if let num = unwrapped as? NSNumber {
        return num.stringValue
    }
    return nil
}

func isSecureField(_ element: AXUIElement) -> Bool {
    let subrole = getAttrString(element, kAXSubroleAttribute) ?? ""
    let role = getAttrString(element, kAXRoleAttribute) ?? ""
    if subrole == "AXSecureTextField" || role == "AXSecureTextField" { return true }
    let meta = [role, subrole,
                getAttrString(element, kAXTitleAttribute) ?? "",
                getAttrString(element, kAXDescriptionAttribute) ?? "",
                getAttrString(element, kAXIdentifierAttribute) ?? ""].joined(separator: " ").lowercased()
    return meta.contains("securetext") || meta.contains("password") || meta.contains("passcode")
}

func enableManualAccessibility(_ appEl: AXUIElement) {
    // Electron, Chromium, Flutter, and WebKit apps expose their live semantics/DOM tree once these attributes are enabled.
    _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

func safeSelectorValue(_ value: String) -> Bool {
    !value.isEmpty && !value.unicodeScalars.contains { "/'\n\r\0".unicodeScalars.contains($0) }
}

func getActions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    let err = AXUIElementCopyActionNames(element, &names)
    guard err == .success, let arr = names as? [String] else { return [] }
    return arr
}

func getChildren(_ element: AXUIElement) -> [AXUIElement] {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    guard err == .success, let arr = value as? [AXUIElement] else { return [] }
    return arr
}

func getFrame(_ element: AXUIElement) -> CGRect? {
    guard let posVal = getAttribute(element, kAXPositionAttribute),
          let sizeVal = getAttribute(element, kAXSizeAttribute),
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else { return nil }
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &size),
          pos.x.isFinite && pos.y.isFinite && size.width.isFinite && size.height.isFinite,
          size.width > 0 && size.height > 0 else { return nil }
    return CGRect(origin: pos, size: size)
}

func activateApp(pid: Int32) {
    if let app = NSRunningApplication(processIdentifier: pid) {
        _ = app.activate(options: [])
        usleep(60_000)
    }
}

func raiseOwningWindow(_ element: AXUIElement) {
    if let win = getAttribute(element, kAXWindowAttribute), CFGetTypeID(win) == AXUIElementGetTypeID() {
        _ = AXUIElementPerformAction(win as! AXUIElement, kAXRaiseAction as CFString)
        usleep(40_000)
    }
}

func postMouseClick(at point: CGPoint, doubleClick: Bool = false) -> Bool {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
        return false
    }
    down.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
    if doubleClick {
        usleep(35_000)
        guard let down2 = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
              let up2 = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
            return false
        }
        down2.setIntegerValueField(.mouseEventClickState, value: 2)
        up2.setIntegerValueField(.mouseEventClickState, value: 2)
        down2.post(tap: .cghidEventTap)
        usleep(20_000)
        up2.post(tap: .cghidEventTap)
    }
    return true
}

func isPointInsideAppWindow(pid: Int32, point: CGPoint) -> Bool {
    guard let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return true
    }
    for info in windowList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let boundsDict = info[kCGWindowBounds as String] as? NSDictionary else { continue }
        var rect = CGRect.zero
        if CGRectMakeWithDictionaryRepresentation(boundsDict, &rect), rect.insetBy(dx: -4, dy: -4).contains(point) {
            return true
        }
    }
    return false
}

func isSecureElementAtPoint(_ point: CGPoint, appEl: AXUIElement) -> Bool {
    let sysWide = AXUIElementCreateSystemWide()
    var hit: AXUIElement?
    if AXUIElementCopyElementAtPosition(sysWide, Float(point.x), Float(point.y), &hit) == .success, let el = hit {
        if isSecureField(el) { return true }
    }
    if let focused = getAttribute(appEl, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
        if isSecureField(focused as! AXUIElement) { return true }
    }
    return false
}

let keyCodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51,
    "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116,
    "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
]

func postKeyPress(pid: Int32, keyCode: CGKeyCode, flags: CGEventFlags = []) -> Bool {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) else {
        return false
    }
    down.flags = flags
    up.flags = flags
    down.postToPid(pid)
    usleep(15_000)
    up.postToPid(pid)
    return true
}

func postUnicodeText(pid: Int32, text: String) -> Bool {
    guard let src = CGEventSource(stateID: .hidSystemState) else { return false }
    let units = Array(text.utf16)
    var index = 0
    while index < units.count {
        let codeUnit = units[index]
        if codeUnit == 10 || codeUnit == 13 {
            if !postKeyPress(pid: pid, keyCode: 36) { return false }
            index += 1
            continue
        }
        if codeUnit == 9 {
            if !postKeyPress(pid: pid, keyCode: 48) { return false }
            index += 1
            continue
        }
        var end = min(units.count, index + 16)
        for j in index..<end {
            if units[j] == 10 || units[j] == 13 || units[j] == 9 {
                end = j
                break
            }
        }
        let slice = Array(units[index..<end])
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else {
            return false
        }
        slice.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
            up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
        }
        down.postToPid(pid)
        usleep(10_000)
        up.postToPid(pid)
        usleep(10_000)
        index = end
    }
    return true
}

func normalizeMenuTitle(_ raw: String) -> String {
    raw.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "…", with: "...")
        .lowercased()
}

func formatMenuShortcut(_ item: AXUIElement) -> String? {
    guard let cmdChar = getAttrString(item, "AXMenuItemCmdChar", limit: 16), !cmdChar.isEmpty else { return nil }
    let modsRaw = (getAttribute(item, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
    // In macOS AXMenuItemCmdModifiers: bit 0 = shift, bit 1 = option, bit 2 = control, bit 3 = no-command (Command is default unless bit 3 is set).
    var parts: [String] = []
    if (modsRaw & 4) != 0 { parts.append("ctrl") }
    if (modsRaw & 2) != 0 { parts.append("alt") }
    if (modsRaw & 1) != 0 { parts.append("shift") }
    if (modsRaw & 8) == 0 { parts.append("cmd") }
    parts.append(cmdChar.lowercased())
    return parts.joined(separator: "+")
}

func dumpMenuBarItems(appEl: AXUIElement, maxItems: Int = 200) -> [AXMenuEntry] {
    var menuBar: AXUIElement?
    if let attr = getAttribute(appEl, kAXMenuBarAttribute), CFGetTypeID(attr) == AXUIElementGetTypeID() {
        menuBar = (attr as! AXUIElement)
    } else {
        menuBar = getChildren(appEl).first { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenuBar" }
    }
    guard let bar = menuBar else { return [] }
    let barItems = getChildren(bar).filter { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenuBarItem" }
    var results: [AXMenuEntry] = []
    var seen = Set<String>()

    func walkMenu(_ menu: AXUIElement, prefix: [String], depth: Int) {
        if depth > 3 || results.count >= maxItems { return }
        for child in getChildren(menu) {
            if results.count >= maxItems { break }
            let role = getAttrString(child, kAXRoleAttribute) ?? ""
            guard role == "AXMenuItem" else { continue }
            guard let title = getAttrString(child, kAXTitleAttribute, limit: 100)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty else { continue }
            if title == "Separator" || title.allSatisfy({ $0 == "-" }) { continue }
            let subMenus = getChildren(child).filter { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenu" }
            let pathParts = prefix + [title]
            if let sub = subMenus.first {
                walkMenu(sub, prefix: pathParts, depth: depth + 1)
                continue
            }
            let enabled = (getAttribute(child, kAXEnabledAttribute) as? Bool) ?? true
            let path = pathParts.joined(separator: " > ")
            let norm = normalizeMenuTitle(path)
            if seen.contains(norm) { continue }
            seen.insert(norm)
            results.append(AXMenuEntry(path: path, title: title, enabled: enabled, shortcut: formatMenuShortcut(child)))
        }
    }

    for (idx, topItem) in barItems.enumerated() {
        if results.count >= maxItems { break }
        guard let topTitle = getAttrString(topItem, kAXTitleAttribute, limit: 80)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !topTitle.isEmpty else { continue }
        // Skip the macOS Apple system menu (index 0, title "Apple" or "").
        if idx == 0 && (topTitle == "Apple" || topTitle == "") { continue }
        if let menu = getChildren(topItem).first(where: { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenu" }) {
            walkMenu(menu, prefix: [topTitle], depth: 1)
        }
    }
    return results
}

func scoreElementMatch(_ entry: AXSnapshotEntry, query: String) -> Int {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return 0 }
    let fields = [entry.identifier, entry.title, entry.descriptionText].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
    var best = 0
    for f in fields {
        if f == q { best = max(best, 100) }
        else if f.hasPrefix(q) { best = max(best, 75) }
        else if f.contains(q) { best = max(best, 50) }
    }
    if best == 0 && entry.role.lowercased().contains(q) { best = 20 }
    return best
}

func findRawSecureCandidate(in element: AXUIElement, query: String, depth: Int = 0) -> Bool {
    if depth > 8 { return false }
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if isSecureField(element) {
        let meta = [getAttrString(element, kAXIdentifierAttribute) ?? "",
                    getAttrString(element, kAXTitleAttribute) ?? "",
                    getAttrString(element, kAXDescriptionAttribute) ?? ""].map { $0.lowercased() }
        if meta.contains(where: { !$0.isEmpty && ($0 == q || $0.contains(q)) }) {
            return true
        }
    }
    for child in getChildren(element).prefix(80) {
        if findRawSecureCandidate(in: child, query: query, depth: depth + 1) { return true }
    }
    return false
}

func clickMenuPath(appEl: AXUIElement, menuPath: String) -> Result<String, NSError> {
    let parts = menuPath.split(separator: ">").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard parts.count >= 2 else {
        return .failure(NSError(domain: "ec-ax", code: 1, userInfo: [NSLocalizedDescriptionKey: "AXMenuClick requires a menu path like 'File > New'"]))
    }
    var menuBar: AXUIElement?
    if let attr = getAttribute(appEl, kAXMenuBarAttribute), CFGetTypeID(attr) == AXUIElementGetTypeID() {
        menuBar = (attr as! AXUIElement)
    } else {
        menuBar = getChildren(appEl).first { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenuBar" }
    }
    guard let bar = menuBar else {
        return .failure(NSError(domain: "ec-ax", code: 4, userInfo: [NSLocalizedDescriptionKey: "AXMenuBar not found on target application"]))
    }
    let barItems = getChildren(bar).filter { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenuBarItem" }
    let firstNeedle = normalizeMenuTitle(parts[0])
    guard let topItem = barItems.first(where: { normalizeMenuTitle(getAttrString($0, kAXTitleAttribute) ?? "") == firstNeedle })
            ?? barItems.first(where: { normalizeMenuTitle(getAttrString($0, kAXTitleAttribute) ?? "").hasPrefix(firstNeedle) }) else {
        return .failure(NSError(domain: "ec-ax", code: 4, userInfo: [NSLocalizedDescriptionKey: "Menu bar item not found: \(parts[0])"]))
    }
    var currentMenu = getChildren(topItem).first { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenu" }
    var matchedPath: [String] = [getAttrString(topItem, kAXTitleAttribute) ?? parts[0]]

    for (idx, segment) in parts.dropFirst().enumerated() {
        guard let menu = currentMenu else {
            return .failure(NSError(domain: "ec-ax", code: 4, userInfo: [NSLocalizedDescriptionKey: "Submenu unavailable before '\(segment)'"]))
        }
        let items = getChildren(menu).filter { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenuItem" }
        let needle = normalizeMenuTitle(segment)
        let exact = items.filter { normalizeMenuTitle(getAttrString($0, kAXTitleAttribute) ?? "") == needle }
        let chosen: AXUIElement?
        if exact.count == 1 {
            chosen = exact[0]
        } else if exact.count > 1 {
            chosen = exact.first { (getAttribute($0, kAXEnabledAttribute) as? Bool) != false } ?? exact[0]
        } else {
            let fuzzy = items.filter { normalizeMenuTitle(getAttrString($0, kAXTitleAttribute) ?? "").contains(needle) }
            chosen = fuzzy.count == 1 ? fuzzy[0] : nil
        }
        guard let item = chosen else {
            return .failure(NSError(domain: "ec-ax", code: 4, userInfo: [NSLocalizedDescriptionKey: "Menu item not found or ambiguous: \(segment)"]))
        }
        let itemTitle = getAttrString(item, kAXTitleAttribute) ?? segment
        matchedPath.append(itemTitle)
        if idx == parts.count - 2 {
            if let enabled = getAttribute(item, kAXEnabledAttribute) as? Bool, !enabled {
                return .failure(NSError(domain: "ec-ax", code: 5, userInfo: [NSLocalizedDescriptionKey: "Menu item is disabled: \(matchedPath.joined(separator: " > "))"]))
            }
            let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
            if err != .success {
                return .failure(NSError(domain: "ec-ax", code: 5, userInfo: [NSLocalizedDescriptionKey: "AXMenuClick failed with code \(err.rawValue)"]))
            }
            return .success(matchedPath.joined(separator: " > "))
        }
        currentMenu = getChildren(item).first { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXMenu" }
    }
    return .failure(NSError(domain: "ec-ax", code: 4, userInfo: [NSLocalizedDescriptionKey: "Menu path did not resolve to a leaf menu item"]))
}

final class MutableNode {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let title: String?
    let descriptionText: String?
    let identifier: String?
    let valuePreview: String?
    let actions: [String]
    let selectorPath: String
    let depth: Int
    var children: [MutableNode] = []

    init(element: AXUIElement, role: String, subrole: String?, title: String?, descriptionText: String?,
         identifier: String?, valuePreview: String?, actions: [String], selectorPath: String, depth: Int) {
        self.element = element
        self.role = role
        self.subrole = subrole
        self.title = title
        self.descriptionText = descriptionText
        self.identifier = identifier
        self.valuePreview = valuePreview
        self.actions = actions
        self.selectorPath = selectorPath
        self.depth = depth
    }

    func freeze() -> AXNodeInfo {
        AXNodeInfo(
            role: role,
            subrole: subrole,
            title: title,
            descriptionText: descriptionText,
            identifier: identifier,
            valuePreview: valuePreview,
            actions: actions,
            selectorPath: selectorPath,
            children: children.map { $0.freeze() }
        )
    }
}

let repetitiveContainerRoles: Set<String> = ["AXRow", "AXCell", "AXColumn", "AXOutlineRow"]
let interactiveRoles: Set<String> = [
    "AXButton", "AXMenuItem", "AXMenuBarItem", "AXTextField", "AXSearchField", "AXTextArea",
    "AXComboBox", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab",
    "AXSlider", "AXIncrementor", "AXLink", "AXStaticText"
]
let readableTextRoles: Set<String> = [
    "AXStaticText", "AXTextField", "AXTextArea", "AXSearchField", "AXHeading", "AXLink", "AXButton", "AXWindow"
]

func makeNode(_ element: AXUIElement, selectorPath: String, depth: Int, includeValues: Bool) -> MutableNode? {
    if isSecureField(element) { return nil }
    let role = getAttrString(element, kAXRoleAttribute) ?? "AXUnknown"
    let subrole = getAttrString(element, kAXSubroleAttribute)
    let title = getAttrString(element, kAXTitleAttribute)
    let desc = getAttrString(element, kAXDescriptionAttribute)
    let ident = getAttrString(element, kAXIdentifierAttribute)
    let valPreview = includeValues ? getAttrString(element, kAXValueAttribute, limit: 512) : nil
    let actions = getActions(element)
    return MutableNode(
        element: element,
        role: role,
        subrole: subrole,
        title: title,
        descriptionText: desc,
        identifier: ident,
        valuePreview: valPreview,
        actions: actions,
        selectorPath: selectorPath.isEmpty ? role : selectorPath,
        depth: depth
    )
}

func dumpTreeStratifiedBFS(_ rootEl: AXUIElement, maxDepth: Int, maxNodes: Int, includeValues: Bool, basePath: String = "", includeMenuBar: Bool = true) -> AXNodeInfo? {
    var budget = maxNodes
    guard budget > 0, let root = makeNode(rootEl, selectorPath: basePath, depth: 0, includeValues: includeValues) else {
        return nil
    }
    budget -= 1

    // Priority stratified BFS prevents a single giant MenuBar or sidebar list from starving main windows.
    var windowQueue: [MutableNode] = []
    var menuQueue: [MutableNode] = []
    var generalQueue: [MutableNode] = [root]

    func expand(_ parent: MutableNode) {
        guard parent.depth < maxDepth, budget > 0 else { return }
        let rawChildren = getChildren(parent.element).map { child in
            (child,
             getAttrString(child, kAXRoleAttribute) ?? "AXUnknown",
             getAttrString(child, kAXIdentifierAttribute, limit: nil),
             getAttrString(child, kAXTitleAttribute, limit: nil),
             getAttrString(child, kAXDescriptionAttribute, limit: nil))
        }
        var identifierCounts: [String: Int] = [:]
        var titleCounts: [String: Int] = [:]
        var descCounts: [String: Int] = [:]
        for (_, role, id, title, desc) in rawChildren {
            if let id { identifierCounts[role + "\0" + id, default: 0] += 1 }
            if let title { titleCounts[role + "\0" + title, default: 0] += 1 }
            if let desc { descCounts[role + "\0" + desc, default: 0] += 1 }
        }
        var roleCounters: [String: Int] = [:]
        var emittedPerRole: [String: Int] = [:]
        for (child, childRole, childIdent, childTitle, childDesc) in rawChildren {
            if budget <= 0 { break }
            let idx = roleCounters[childRole, default: 0]
            roleCounters[childRole] = idx + 1

            if !includeMenuBar && (childRole == "AXMenuBar" || childRole == "AXMenuBarItem") {
                continue
            }

            // Cap repetitive rows/cells within a single container so interactive controls elsewhere are reached.
            if repetitiveContainerRoles.contains(childRole) && emittedPerRole[childRole, default: 0] >= 32 {
                continue
            }

            let segment: String
            if let cid = childIdent, safeSelectorValue(cid),
               identifierCounts[childRole + "\0" + cid] == 1 {
                segment = "\(childRole)[@id='\(cid)']"
            } else if let title = childTitle, title.count <= 80, safeSelectorValue(title),
                      titleCounts[childRole + "\0" + title] == 1 {
                segment = "\(childRole)[@title='\(title)']"
            } else if let desc = childDesc, desc.count <= 80, safeSelectorValue(desc),
                      descCounts[childRole + "\0" + desc] == 1 {
                segment = "\(childRole)[@desc='\(desc)']"
            } else {
                segment = "\(childRole)[\(idx)]"
            }
            let prefix = parent.depth == 0 ? parent.selectorPath : parent.selectorPath
            let childPath = "\(prefix)/\(segment)"
            guard let childNode = makeNode(child, selectorPath: childPath, depth: parent.depth + 1, includeValues: includeValues) else {
                continue
            }
            budget -= 1
            emittedPerRole[childRole, default: 0] += 1
            parent.children.append(childNode)
            if childNode.depth < maxDepth {
                if childRole == "AXWindow" || childRole == "AXToolbar" || childRole == "AXWebArea" || childRole == "AXSheet" {
                    windowQueue.append(childNode)
                } else if childRole == "AXMenuBar" || childRole == "AXMenuBarItem" || childRole == "AXMenu" {
                    menuQueue.append(childNode)
                } else {
                    generalQueue.append(childNode)
                }
            }
        }
    }

    var windowIdx = 0, generalIdx = 0, menuIdx = 0
    var turn = 0
    while budget > 0 && (windowIdx < windowQueue.count || generalIdx < generalQueue.count || menuIdx < menuQueue.count) {
        let pickMenu = (turn % 4 == 3) && menuIdx < menuQueue.count
        turn += 1
        if !pickMenu {
            if windowIdx < windowQueue.count {
                let next = windowQueue[windowIdx]
                windowIdx += 1
                expand(next)
                continue
            }
            if generalIdx < generalQueue.count {
                let next = generalQueue[generalIdx]
                generalIdx += 1
                expand(next)
                continue
            }
        }
        if menuIdx < menuQueue.count {
            let next = menuQueue[menuIdx]
            menuIdx += 1
            expand(next)
        }
    }

    return root.freeze()
}

func collectSnapshotEntries(_ node: AXNodeInfo, query: String?, limit: Int, out: inout [AXSnapshotEntry]) {
    if out.count >= limit { return }
    let interesting = interactiveRoles.contains(node.role) || !node.actions.isEmpty
    if interesting && (node.title != nil || node.identifier != nil || node.descriptionText != nil) {
        let haystack = [node.role, node.subrole ?? "", node.title ?? "", node.descriptionText ?? "", node.identifier ?? ""]
            .joined(separator: " ").lowercased()
        if query == nil || haystack.contains(query!) {
            out.append(AXSnapshotEntry(
                role: node.role,
                subrole: node.subrole,
                title: node.title,
                descriptionText: node.descriptionText,
                identifier: node.identifier,
                enabled: nil,
                actions: node.actions,
                selectorPath: node.selectorPath
            ))
        }
    }
    for child in node.children {
        if out.count >= limit { break }
        collectSnapshotEntries(child, query: query, limit: limit, out: &out)
    }
}

func collectWindowTexts(_ node: AXNodeInfo, limit: Int, out: inout [AXTextEntry]) {
    if out.count >= limit { return }
    if readableTextRoles.contains(node.role) {
        let textVal = node.valuePreview ?? node.title ?? node.descriptionText
        if let text = textVal, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            out.append(AXTextEntry(role: node.role, title: node.title, value: text, selectorPath: node.selectorPath))
        }
    }
    for child in node.children {
        if out.count >= limit { break }
        collectWindowTexts(child, limit: limit, out: &out)
    }
}

func resolveSelector(root: AXUIElement, selector: String) -> AXUIElement? {
    var segments = selector.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard let first = segments.first, !segments.contains("") else { return nil }
    if first == getAttrString(root, kAXRoleAttribute) { segments.removeFirst() }
    var current = root
    for seg in segments {
        let children = getChildren(current)
        let idRange = seg.range(of: "[@id='")
        let titleRange = seg.range(of: "[@title='")
        let descRange = seg.range(of: "[@desc='")
        if let range = idRange ?? titleRange ?? descRange, seg.hasSuffix("']"),
           range.upperBound <= seg.index(seg.endIndex, offsetBy: -2) {
            let rolePart = String(seg[..<range.lowerBound])
            let value = String(seg[range.upperBound..<seg.index(seg.endIndex, offsetBy: -2)])
            guard safeSelectorValue(value) else { return nil }
            let attribute = idRange != nil ? kAXIdentifierAttribute :
                titleRange != nil ? kAXTitleAttribute : kAXDescriptionAttribute
            let matches = children.filter {
                (getAttrString($0, kAXRoleAttribute) ?? "AXUnknown") == rolePart &&
                getAttrString($0, attribute, limit: nil) == value
            }
            guard matches.count == 1 else { return nil }
            current = matches[0]
        } else if let idxStart = seg.firstIndex(of: "["), seg.hasSuffix("]") {
            let rolePart = String(seg[..<idxStart])
            let numStr = String(seg[seg.index(after: idxStart)..<seg.index(before: seg.endIndex)])
            guard let targetIdx = Int(numStr) else { return nil }
            let sameRole = children.filter { (getAttrString($0, kAXRoleAttribute) ?? "AXUnknown") == rolePart }
            guard targetIdx >= 0 && targetIdx < sameRole.count else { return nil }
            current = sameRole[targetIdx]
        } else {
            guard let matched = children.first(where: { (getAttrString($0, kAXRoleAttribute) ?? "") == seg }) else {
                return nil
            }
            current = matched
        }
    }
    return current
}

func findAppPid(bundleId: String) -> Int32? {
    let apps = NSWorkspace.shared.runningApplications
    let matches = apps.filter { $0.bundleIdentifier == bundleId }
    return matches.count == 1 ? matches[0].processIdentifier : nil
}

let args = Array(CommandLine.arguments.dropFirst())
let subcommand = args.first ?? "help"

func argValue(_ flag: String) -> String? {
    let switches: Set<String> = ["--prompt", "--include-values", "--double"]
    var idx = 1
    while idx < args.count {
        if switches.contains(args[idx]) { idx += 1; continue }
        guard idx + 1 < args.count else { return nil }
        if args[idx] == flag { return args[idx + 1] }
        idx += 2
    }
    return nil
}

switch subcommand {
case "check-permission":
    let prompt = args.contains("--prompt")
    let trusted: Bool
    if prompt {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        trusted = AXIsProcessTrustedWithOptions(opts)
    } else {
        trusted = AXIsProcessTrusted()
    }
    struct PermResult: Codable { let trusted: Bool }
    printJSON(CommandResponse(ok: true, error: nil, data: PermResult(trusted: trusted)))

case "list-apps":
    let apps = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
        .map {
            RunningAppInfo(
                bundleId: $0.bundleIdentifier ?? "",
                name: $0.localizedName ?? $0.bundleIdentifier ?? "Unknown",
                pid: $0.processIdentifier,
                bundlePath: $0.bundleURL?.path
            )
        }
    printJSON(CommandResponse(ok: true, error: nil, data: apps))

case "dump":
    guard let bundleId = argValue("--bundle-id") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --bundle-id", data: nil))
        exit(1)
    }
    guard AXIsProcessTrusted() else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_PERMISSION_DENIED: macOS Accessibility permission not granted", data: nil))
        exit(2)
    }
    guard let pid = findAppPid(bundleId: bundleId) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "APP_NOT_RUNNING: \(bundleId)", data: nil))
        exit(3)
    }
    let maxDepth = min(20, max(0, Int(argValue("--max-depth") ?? "5") ?? 5))
    let maxNodes = min(5000, max(1, Int(argValue("--max-nodes") ?? "400") ?? 400))
    let appEl = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appEl)
    let tree = dumpTreeStratifiedBFS(appEl, maxDepth: maxDepth, maxNodes: maxNodes,
                                     includeValues: args.contains("--include-values"))
    printJSON(CommandResponse(ok: true, error: nil, data: tree))

case "dump-menus":
    guard let bundleId = argValue("--bundle-id") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --bundle-id", data: nil))
        exit(1)
    }
    guard AXIsProcessTrusted() else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_PERMISSION_DENIED: macOS Accessibility permission not granted", data: nil))
        exit(2)
    }
    guard let pid = findAppPid(bundleId: bundleId) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "APP_NOT_RUNNING: \(bundleId)", data: nil))
        exit(3)
    }
    let appEl = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appEl)
    let maxItems = min(300, max(1, Int(argValue("--max-items") ?? "200") ?? 200))
    let items = dumpMenuBarItems(appEl: appEl, maxItems: maxItems)
    struct MenuDumpResult: Codable { let bundleId: String; let count: Int; let items: [AXMenuEntry] }
    printJSON(CommandResponse(ok: true, error: nil, data: MenuDumpResult(bundleId: bundleId, count: items.count, items: items)))

case "perform":
    guard let bundleId = argValue("--bundle-id"),
          let selector = argValue("--selector"),
          let action = argValue("--action") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --bundle-id, --selector, or --action", data: nil))
        exit(1)
    }
    guard AXIsProcessTrusted() else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_PERMISSION_DENIED: macOS Accessibility permission not granted", data: nil))
        exit(2)
    }
    guard let pid = findAppPid(bundleId: bundleId) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "APP_NOT_RUNNING: \(bundleId)", data: nil))
        exit(3)
    }
    let appEl = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appEl)

    if action == "AXMenuClick" {
        guard let menuPath = argValue("--value") else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --value menu path for AXMenuClick", data: nil))
            exit(1)
        }
        switch clickMenuPath(appEl: appEl, menuPath: menuPath) {
        case .success(let matched):
            struct MenuDone: Codable { let bundleId: String; let action: String; let menuPath: String }
            printJSON(CommandResponse(ok: true, error: nil, data: MenuDone(bundleId: bundleId, action: action, menuPath: matched)))
        case .failure(let err):
            printJSON(CommandResponse<[String: String]>(ok: false, error: err.localizedDescription, data: nil))
            exit(Int32(err.code))
        }
        break
    }

    if action == "AXKeyCombo" {
        guard let combo = argValue("--value")?.trimmingCharacters(in: .whitespacesAndNewlines), !combo.isEmpty else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --value key combo for AXKeyCombo", data: nil))
            exit(1)
        }
        let tokens = combo.lowercased().split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
        var flags: CGEventFlags = []
        var keyToken: String?
        for tok in tokens {
            switch tok {
            case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "opt", "option": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default:
                if keyToken != nil {
                    printJSON(CommandResponse<[String: String]>(ok: false, error: "AXKeyCombo accepts a single key with modifiers", data: nil))
                    exit(1)
                }
                keyToken = tok
            }
        }
        guard let key = keyToken, let code = keyCodeMap[key] else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Unsupported key in AXKeyCombo: \(combo)", data: nil))
            exit(1)
        }
        activateApp(pid: pid)
        guard postKeyPress(pid: pid, keyCode: code, flags: flags) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_KEY_COMBO_FAILED", data: nil))
            exit(5)
        }
        struct KeyDone: Codable { let bundleId: String; let action: String; let combo: String }
        printJSON(CommandResponse(ok: true, error: nil, data: KeyDone(bundleId: bundleId, action: action, combo: combo)))
        break
    }

    if action == "AXWindowAction" {
        let op = (argValue("--value") ?? "list").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let windows = getChildren(appEl).filter { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXWindow" }
        if op == "list" {
            let mainWin = getAttribute(appEl, kAXMainWindowAttribute) ?? getAttribute(appEl, kAXFocusedWindowAttribute)
            let infos: [AXWindowInfo] = windows.enumerated().map { (idx, win) in
                let frame = getFrame(win)
                let isMain = mainWin != nil && CFEqual(win, mainWin!)
                return AXWindowInfo(
                    index: idx,
                    title: getAttrString(win, kAXTitleAttribute),
                    minimized: (getAttribute(win, kAXMinimizedAttribute) as? Bool) ?? false,
                    main: isMain,
                    x: frame.map { Double($0.origin.x) },
                    y: frame.map { Double($0.origin.y) },
                    width: frame.map { Double($0.size.width) },
                    height: frame.map { Double($0.size.height) }
                )
            }
            struct WinList: Codable { let bundleId: String; let action: String; let operation: String; let count: Int; let windows: [AXWindowInfo] }
            printJSON(CommandResponse(ok: true, error: nil, data: WinList(bundleId: bundleId, action: action, operation: op, count: infos.count, windows: infos)))
            break
        }
        let targetWin: AXUIElement? = {
            if let focused = getAttribute(appEl, kAXFocusedWindowAttribute) ?? getAttribute(appEl, kAXMainWindowAttribute),
               CFGetTypeID(focused) == AXUIElementGetTypeID() {
                return (focused as! AXUIElement)
            }
            return windows.first
        }()
        guard let win = targetWin else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_WINDOW_NOT_FOUND", data: nil))
            exit(4)
        }
        switch op {
        case "focus", "raise":
            activateApp(pid: pid)
            _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
        case "minimize":
            let err = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
            if err != .success {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_WINDOW_MINIMIZE_FAILED: code \(err.rawValue)", data: nil))
                exit(5)
            }
        case "close":
            if let closeBtn = getAttribute(win, kAXCloseButtonAttribute), CFGetTypeID(closeBtn) == AXUIElementGetTypeID() {
                _ = AXUIElementPerformAction(closeBtn as! AXUIElement, kAXPressAction as CFString)
            } else {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_WINDOW_CLOSE_UNSUPPORTED", data: nil))
                exit(5)
            }
        default:
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Unsupported AXWindowAction operation: \(op)", data: nil))
            exit(1)
        }
        struct WinDone: Codable { let bundleId: String; let action: String; let operation: String; let title: String? }
        printJSON(CommandResponse(ok: true, error: nil, data: WinDone(bundleId: bundleId, action: action, operation: op, title: getAttrString(win, kAXTitleAttribute))))
        break
    }

    if action == "AXClickText" {
        guard let query = (argValue("--query") ?? argValue("--value"))?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --query or --value for AXClickText", data: nil))
            exit(1)
        }
        let clickRoles: Set<String> = ["AXButton", "AXMenuItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab", "AXLink"]
        guard let tree = dumpTreeStratifiedBFS(appEl, maxDepth: 10, maxNodes: 800, includeValues: false, basePath: "AXApplication", includeMenuBar: false) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_CLICK_TEXT_EMPTY_TREE", data: nil))
            exit(4)
        }
        var entries: [AXSnapshotEntry] = []
        collectSnapshotEntries(tree, query: nil, limit: 300, out: &entries)
        var bestEntry: AXSnapshotEntry?
        var bestScore = 0
        for entry in entries {
            var score = scoreElementMatch(entry, query: query)
            guard score > 0 else { continue }
            if clickRoles.contains(entry.role) || entry.actions.contains("AXPress") { score += 25 }
            if score > bestScore { bestScore = score; bestEntry = entry }
        }
        guard let winner = bestEntry, let el = resolveSelector(root: appEl, selector: winner.selectorPath) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_TEXT_NOT_FOUND: \(query)", data: nil))
            exit(4)
        }
        var clickMethod = "AXPress"
        if AXUIElementPerformAction(el, kAXPressAction as CFString) != .success {
            guard let rect = getFrame(el) else {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_CLICK_FAILED: matched element has no screen bounds", data: nil))
                exit(5)
            }
            activateApp(pid: pid)
            raiseOwningWindow(el)
            guard postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY)) else {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_CLICK_FAILED: CGEvent click failed", data: nil))
                exit(5)
            }
            clickMethod = "CGEvent"
        }
        struct ClickTextDone: Codable {
            let bundleId: String; let action: String; let query: String
            let matchedSelector: String; let matchedRole: String; let matchedTitle: String?; let method: String
        }
        printJSON(CommandResponse(ok: true, error: nil, data: ClickTextDone(
            bundleId: bundleId, action: action, query: query,
            matchedSelector: winner.selectorPath, matchedRole: winner.role, matchedTitle: winner.title ?? winner.identifier, method: clickMethod)))
        break
    }

    if action == "AXFillField" {
        guard let query = argValue("--query")?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty,
              let text = argValue("--value") else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --query or --value for AXFillField", data: nil))
            exit(1)
        }
        guard text.count <= 4096 else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AXFillField exceeds 4096 characters", data: nil))
            exit(1)
        }
        if findRawSecureCandidate(in: appEl, query: query) {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
            exit(6)
        }
        let editRoles: Set<String> = ["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]
        guard let tree = dumpTreeStratifiedBFS(appEl, maxDepth: 10, maxNodes: 800, includeValues: false, basePath: "AXApplication", includeMenuBar: false) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_FILL_FIELD_EMPTY_TREE", data: nil))
            exit(4)
        }
        var entries: [AXSnapshotEntry] = []
        collectSnapshotEntries(tree, query: nil, limit: 300, out: &entries)
        let editEntries = entries.filter { editRoles.contains($0.role) }
        var bestEntry: AXSnapshotEntry?
        var bestScore = 0
        for entry in editEntries {
            let score = scoreElementMatch(entry, query: query)
            if score > bestScore { bestScore = score; bestEntry = entry }
        }
        if bestEntry == nil {
            let semanticEditorAliases: Set<String> = [
                "*", "editor", "document", "text", "body", "main", "input", "textarea", "search",
                "文稿", "文档", "正文", "输入框", "内容", "文本框", "编辑", "搜索"
            ]
            let qLower = query.lowercased()
            if semanticEditorAliases.contains(qLower) || editEntries.count == 1 {
                bestEntry = editEntries.first(where: { $0.role == "AXTextArea" }) ?? editEntries.first
            }
        }
        guard let winner = bestEntry, let el = resolveSelector(root: appEl, selector: winner.selectorPath) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_FIELD_NOT_FOUND: \(query)", data: nil))
            exit(4)
        }
        if isSecureField(el) {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
            exit(6)
        }
        var fillMethod = "AXSetValue"
        let setErr = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
        let verified = (setErr == .success) && ((getAttribute(el, kAXValueAttribute) as? String) == text)
        if !verified {
            fillMethod = "CGEvent"
            activateApp(pid: pid)
            raiseOwningWindow(el)
            _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let isFocused = (getAttribute(el, kAXFocusedAttribute) as? Bool) == true
            if !isFocused, let rect = getFrame(el) {
                _ = postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY))
                usleep(40_000)
            }
            guard postUnicodeText(pid: pid, text: text) else {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_FILL_FIELD_FAILED", data: nil))
                exit(5)
            }
        }
        struct FillDone: Codable {
            let bundleId: String; let action: String; let query: String
            let matchedSelector: String; let method: String; let length: Int
        }
        printJSON(CommandResponse(ok: true, error: nil, data: FillDone(
            bundleId: bundleId, action: action, query: query,
            matchedSelector: winner.selectorPath, method: fillMethod, length: text.count)))
        break
    }

    if action == "AXWaitFor" {
        guard let query = (argValue("--query") ?? argValue("--value"))?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --query or --value for AXWaitFor", data: nil))
            exit(1)
        }
        let timeoutMs = min(30_000, max(100, Int(argValue("--timeout-ms") ?? "5000") ?? 5000))
        let qLower = query.lowercased()
        let start = Date()
        while true {
            if let tree = dumpTreeStratifiedBFS(appEl, maxDepth: 10, maxNodes: 600, includeValues: true, basePath: "AXApplication") {
                var snapEntries: [AXSnapshotEntry] = []
                collectSnapshotEntries(tree, query: qLower, limit: 1, out: &snapEntries)
                if let hit = snapEntries.first {
                    let elapsed = Int(Date().timeIntervalSince(start) * 1000)
                    struct WaitHit: Codable { let bundleId: String; let action: String; let query: String; let found: Bool; let matchType: String; let selectorPath: String; let elapsedMs: Int }
                    printJSON(CommandResponse(ok: true, error: nil, data: WaitHit(bundleId: bundleId, action: action, query: query, found: true, matchType: "element", selectorPath: hit.selectorPath, elapsedMs: elapsed)))
                    break
                }
                var textEntries: [AXTextEntry] = []
                collectWindowTexts(tree, limit: 120, out: &textEntries)
                if let hit = textEntries.first(where: { $0.value.lowercased().contains(qLower) || ($0.title?.lowercased().contains(qLower) ?? false) }) {
                    let elapsed = Int(Date().timeIntervalSince(start) * 1000)
                    struct WaitTextHit: Codable { let bundleId: String; let action: String; let query: String; let found: Bool; let matchType: String; let selectorPath: String; let text: String; let elapsedMs: Int }
                    printJSON(CommandResponse(ok: true, error: nil, data: WaitTextHit(bundleId: bundleId, action: action, query: query, found: true, matchType: "text", selectorPath: hit.selectorPath, text: hit.value, elapsedMs: elapsed)))
                    break
                }
            }
            let elapsed = Int(Date().timeIntervalSince(start) * 1000)
            if elapsed >= timeoutMs {
                printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_WAIT_TIMEOUT: '\(query)' did not appear within \(timeoutMs)ms", data: nil))
                exit(4)
            }
            usleep(150_000)
        }
        break
    }

    guard let targetEl = resolveSelector(root: appEl, selector: selector) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "SELECTOR_NOT_FOUND: \(selector)", data: nil))
        exit(4)
    }
    if (action == "AXReadValue" || action == "AXSetValue" || action == "AXTypeText") && isSecureField(targetEl) {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
        exit(6)
    }

    if action == "AXReadWindowText" {
        var rootEl = targetEl
        var rootPath = selector
        if selector == "AXApplication" {
            if let focused = getAttribute(appEl, kAXFocusedWindowAttribute) ?? getAttribute(appEl, kAXMainWindowAttribute),
               CFGetTypeID(focused) == AXUIElementGetTypeID() {
                rootEl = focused as! AXUIElement
                if let title = getAttrString(rootEl, kAXTitleAttribute, limit: 80), safeSelectorValue(title) {
                    rootPath = "AXApplication/AXWindow[@title='\(title)']"
                } else {
                    rootPath = "AXApplication/AXWindow[0]"
                }
            } else if let firstWin = getChildren(appEl).first(where: { (getAttrString($0, kAXRoleAttribute) ?? "") == "AXWindow" }) {
                rootEl = firstWin
                rootPath = "AXApplication/AXWindow[0]"
            }
        }
        guard let tree = dumpTreeStratifiedBFS(rootEl, maxDepth: 12, maxNodes: 600, includeValues: true, basePath: rootPath) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_WINDOW_TEXT_EMPTY", data: nil))
            exit(5)
        }
        var texts: [AXTextEntry] = []
        collectWindowTexts(tree, limit: 120, out: &texts)
        struct WindowTextResult: Codable {
            let bundleId: String
            let selector: String
            let action: String
            let windowTitle: String?
            let count: Int
            let texts: [AXTextEntry]
        }
        printJSON(CommandResponse(ok: true, error: nil, data: WindowTextResult(
            bundleId: bundleId, selector: rootPath, action: action,
            windowTitle: getAttrString(rootEl, kAXTitleAttribute), count: texts.count, texts: texts)))
        break
    } else if action == "AXSnapshot" || action == "AXFind" {
        let query = action == "AXFind" ? argValue("--value")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : nil
        if action == "AXFind" && (query == nil || query!.isEmpty) {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --value query for AXFind", data: nil))
            exit(1)
        }
        guard let tree = dumpTreeStratifiedBFS(targetEl, maxDepth: 10, maxNodes: 800, includeValues: false, basePath: selector, includeMenuBar: false) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SNAPSHOT_EMPTY", data: nil))
            exit(5)
        }
        var entries: [AXSnapshotEntry] = []
        collectSnapshotEntries(tree, query: query, limit: 200, out: &entries)
        struct SnapshotResult: Codable {
            let bundleId: String
            let selector: String
            let action: String
            let count: Int
            let elements: [AXSnapshotEntry]
        }
        printJSON(CommandResponse(ok: true, error: nil, data: SnapshotResult(
            bundleId: bundleId, selector: selector, action: action, count: entries.count, elements: entries)))
        break
    } else if action == "AXClick" {
        if AXUIElementPerformAction(targetEl, kAXPressAction as CFString) == .success {
            struct ClickDone: Codable { let bundleId: String; let selector: String; let action: String; let method: String }
            printJSON(CommandResponse(ok: true, error: nil, data: ClickDone(bundleId: bundleId, selector: selector, action: action, method: "AXPress")))
            break
        }
        guard let rect = getFrame(targetEl) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_CLICK_FAILED: AXPress unsupported and element has no screen bounds", data: nil))
            exit(5)
        }
        activateApp(pid: pid)
        raiseOwningWindow(targetEl)
        let center = CGPoint(x: rect.midX, y: rect.midY)
        guard postMouseClick(at: center) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_CLICK_FAILED: Could not dispatch CGEvent mouse click", data: nil))
            exit(5)
        }
        struct ClickCoordDone: Codable { let bundleId: String; let selector: String; let action: String; let method: String; let x: Double; let y: Double }
        printJSON(CommandResponse(ok: true, error: nil, data: ClickCoordDone(
            bundleId: bundleId, selector: selector, action: action, method: "CGEvent", x: Double(center.x), y: Double(center.y))))
        break
    } else if action == "AXTypeText" {
        guard let text = argValue("--value") else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --value for AXTypeText", data: nil))
            exit(1)
        }
        guard text.count <= 4096 else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AXTypeText exceeds 4096 characters", data: nil))
            exit(1)
        }
        activateApp(pid: pid)
        raiseOwningWindow(targetEl)
        _ = AXUIElementSetAttributeValue(targetEl, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let isFocused = (getAttribute(targetEl, kAXFocusedAttribute) as? Bool) == true
        if !isFocused, let rect = getFrame(targetEl) {
            _ = postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY))
            usleep(40_000)
        }
        guard postUnicodeText(pid: pid, text: text) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_TYPE_TEXT_FAILED", data: nil))
            exit(5)
        }
        struct TypeDone: Codable { let bundleId: String; let selector: String; let action: String; let length: Int }
        printJSON(CommandResponse(ok: true, error: nil, data: TypeDone(bundleId: bundleId, selector: selector, action: action, length: text.count)))
        break
    } else if action == "AXReadValue" {
        struct ReadValue: Codable {
            let bundleId: String; let selector: String; let action: String
            let role: String?; let title: String?; let descriptionText: String?; let identifier: String?
            let enabled: Bool?; let value: String?
        }
        let value = getAttribute(targetEl, kAXValueAttribute)
        printJSON(CommandResponse(ok: true, error: nil, data: ReadValue(bundleId: bundleId, selector: selector, action: action,
            role: getAttrString(targetEl, kAXRoleAttribute), title: getAttrString(targetEl, kAXTitleAttribute),
            descriptionText: getAttrString(targetEl, kAXDescriptionAttribute), identifier: getAttrString(targetEl, kAXIdentifierAttribute),
            enabled: getAttribute(targetEl, kAXEnabledAttribute) as? Bool,
            value: (value as? String).map { String($0.prefix(4096)) } ?? (value as? NSNumber)?.stringValue)))
        break
    } else if action == "AXSetValue" {
        guard let val = argValue("--value") else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --value for AXSetValue", data: nil))
            exit(1)
        }
        let err = AXUIElementSetAttributeValue(targetEl, kAXValueAttribute as CFString, val as CFTypeRef)
        if err != .success {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SET_VALUE_FAILED: code \(err.rawValue)", data: nil))
            exit(5)
        }
    } else {
        let err = AXUIElementPerformAction(targetEl, action as CFString)
        if err != .success {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_ACTION_FAILED: code \(err.rawValue)", data: nil))
            exit(5)
        }
    }
    struct ActionDone: Codable { let bundleId: String; let selector: String; let action: String }
    printJSON(CommandResponse(ok: true, error: nil, data: ActionDone(bundleId: bundleId, selector: selector, action: action)))

case "click-point":
    guard let bundleId = argValue("--bundle-id"),
          let xRaw = argValue("--x"), let x = Double(xRaw), x.isFinite,
          let yRaw = argValue("--y"), let y = Double(yRaw), y.isFinite else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing or invalid --bundle-id, --x, or --y", data: nil))
        exit(1)
    }
    guard AXIsProcessTrusted() else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_PERMISSION_DENIED: macOS Accessibility permission not granted", data: nil))
        exit(2)
    }
    guard let pid = findAppPid(bundleId: bundleId) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "APP_NOT_RUNNING: \(bundleId)", data: nil))
        exit(3)
    }
    let appEl = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appEl)
    activateApp(pid: pid)
    let pt = CGPoint(x: x, y: y)
    guard isPointInsideAppWindow(pid: pid, point: pt) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "POINT_OUTSIDE_APP_WINDOW: (\(x), \(y))", data: nil))
        exit(4)
    }
    if isSecureElementAtPoint(pt, appEl: appEl) {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
        exit(6)
    }
    let dbl = args.contains("--double")
    guard postMouseClick(at: pt, doubleClick: dbl) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "CLICK_POINT_FAILED", data: nil))
        exit(5)
    }
    struct ClickPointDone: Codable { let bundleId: String; let action: String; let x: Double; let y: Double; let doubleClick: Bool }
    printJSON(CommandResponse(ok: true, error: nil, data: ClickPointDone(bundleId: bundleId, action: "click-point", x: x, y: y, doubleClick: dbl)))

case "type-point":
    guard let bundleId = argValue("--bundle-id"),
          let xRaw = argValue("--x"), let x = Double(xRaw), x.isFinite,
          let yRaw = argValue("--y"), let y = Double(yRaw), y.isFinite,
          let text = argValue("--value") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing or invalid --bundle-id, --x, --y, or --value", data: nil))
        exit(1)
    }
    guard text.count <= 4096 else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "type-point exceeds 4096 characters", data: nil))
        exit(1)
    }
    guard AXIsProcessTrusted() else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_PERMISSION_DENIED: macOS Accessibility permission not granted", data: nil))
        exit(2)
    }
    guard let pid = findAppPid(bundleId: bundleId) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "APP_NOT_RUNNING: \(bundleId)", data: nil))
        exit(3)
    }
    let appEl = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appEl)
    activateApp(pid: pid)
    let pt = CGPoint(x: x, y: y)
    guard isPointInsideAppWindow(pid: pid, point: pt) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "POINT_OUTSIDE_APP_WINDOW: (\(x), \(y))", data: nil))
        exit(4)
    }
    if isSecureElementAtPoint(pt, appEl: appEl) {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
        exit(6)
    }
    guard postMouseClick(at: pt) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "CLICK_POINT_FAILED", data: nil))
        exit(5)
    }
    usleep(45_000)
    if isSecureElementAtPoint(pt, appEl: appEl) {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
        exit(6)
    }
    guard postUnicodeText(pid: pid, text: text) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "TYPE_POINT_FAILED", data: nil))
        exit(5)
    }
    struct TypePointDone: Codable { let bundleId: String; let action: String; let x: Double; let y: Double; let length: Int }
    printJSON(CommandResponse(ok: true, error: nil, data: TypePointDone(bundleId: bundleId, action: "type-point", x: x, y: y, length: text.count)))

default:
    struct HelpInfo: Codable { let commands: [String] }
    printJSON(CommandResponse(ok: true, error: nil, data: HelpInfo(commands: [
        "check-permission [--prompt]",
        "list-apps",
        "dump --bundle-id <id> [--max-depth 5] [--max-nodes 400] [--include-values]",
        "dump-menus --bundle-id <id> [--max-items 200]",
        "click-point --bundle-id <id> --x <num> --y <num> [--double]",
        "type-point --bundle-id <id> --x <num> --y <num> --value <text>",
        "perform --bundle-id <id> --selector <path> --action AXReadValue|AXPress|AXSetValue|AXSnapshot|AXFind|AXReadWindowText|AXMenuClick|AXClick|AXClickText|AXTypeText|AXFillField|AXKeyCombo|AXWaitFor|AXWindowAction [--query <q>] [--value <v>] [--timeout-ms <ms>]"
    ])))
}
