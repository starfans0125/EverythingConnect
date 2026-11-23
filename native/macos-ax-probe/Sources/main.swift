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
    let title: String?
    let descriptionText: String?
    let identifier: String?
    let valuePreview: String?
    let actions: [String]
    let selectorPath: String
    let children: [AXNodeInfo]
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
    getAttrString(element, kAXSubroleAttribute) == "AXSecureTextField" ||
        getAttrString(element, kAXRoleAttribute) == "AXSecureTextField"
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

func dumpElement(_ element: AXUIElement, pathPrefix: String, depth: Int, maxDepth: Int, includeValues: Bool, nodeBudget: inout Int) -> AXNodeInfo? {
    if nodeBudget <= 0 || isSecureField(element) { return nil }
    nodeBudget -= 1

    let role = getAttrString(element, kAXRoleAttribute) ?? "AXUnknown"
    let title = getAttrString(element, kAXTitleAttribute)
    let desc = getAttrString(element, kAXDescriptionAttribute)
    let ident = getAttrString(element, kAXIdentifierAttribute)
    let valPreview = includeValues ? getAttrString(element, kAXValueAttribute) : nil
    let actions = getActions(element)

    var childNodes: [AXNodeInfo] = []
    if depth < maxDepth && nodeBudget > 0 {
        let rawChildren = getChildren(element).map { child in
            (child, getAttrString(child, kAXRoleAttribute) ?? "AXUnknown",
             getAttrString(child, kAXIdentifierAttribute, limit: nil), getAttrString(child, kAXTitleAttribute, limit: nil))
        }
        var identifierCounts: [String: Int] = [:]
        var titleCounts: [String: Int] = [:]
        for (_, role, id, title) in rawChildren {
            if let id { identifierCounts[role + "\0" + id, default: 0] += 1 }
            if let title { titleCounts[role + "\0" + title, default: 0] += 1 }
        }
        var roleCounters: [String: Int] = [:]
        for (child, childRole, childIdent, childTitle) in rawChildren {
            if nodeBudget <= 0 { break }
            let idx = roleCounters[childRole, default: 0]
            roleCounters[childRole] = idx + 1

            let segment: String
            if let cid = childIdent, safeSelectorValue(cid),
               identifierCounts[childRole + "\0" + cid] == 1 {
                segment = "\(childRole)[@id='\(cid)']"
            } else if let title = childTitle, title.count <= 80, safeSelectorValue(title),
                      titleCounts[childRole + "\0" + title] == 1 {
                segment = "\(childRole)[@title='\(title)']"
            } else {
                segment = "\(childRole)[\(idx)]"
            }
            let childPath = pathPrefix.isEmpty ? segment : "\(pathPrefix)/\(segment)"
            if let dumped = dumpElement(child, pathPrefix: childPath, depth: depth + 1, maxDepth: maxDepth, includeValues: includeValues, nodeBudget: &nodeBudget) {
                childNodes.append(dumped)
            }
        }
    }

    return AXNodeInfo(
        role: role,
        title: title,
        descriptionText: desc,
        identifier: ident,
        valuePreview: valPreview,
        actions: actions,
        selectorPath: pathPrefix.isEmpty ? role : pathPrefix,
        children: childNodes
    )
}

func resolveSelector(root: AXUIElement, selector: String) -> AXUIElement? {
    var segments = selector.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard let first = segments.first, !segments.contains("") else { return nil }
    if first == getAttrString(root, kAXRoleAttribute) { segments.removeFirst() }
    var current = root
    for seg in segments {
        let children = getChildren(current)
        let idRange = seg.range(of: "[@id='")
        if let range = idRange ?? seg.range(of: "[@title='"), seg.hasSuffix("']"),
           range.upperBound <= seg.index(seg.endIndex, offsetBy: -2) {
            let rolePart = String(seg[..<range.lowerBound])
            let value = String(seg[range.upperBound..<seg.index(seg.endIndex, offsetBy: -2)])
            guard safeSelectorValue(value) else { return nil }
            let attribute = idRange != nil ? kAXIdentifierAttribute : kAXTitleAttribute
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
    let switches: Set<String> = ["--prompt", "--include-values"]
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
    var budget = min(5000, max(1, Int(argValue("--max-nodes") ?? "400") ?? 400))
    let appEl = AXUIElementCreateApplication(pid)
    let tree = dumpElement(appEl, pathPrefix: "", depth: 0, maxDepth: maxDepth,
                           includeValues: args.contains("--include-values"), nodeBudget: &budget)
    printJSON(CommandResponse(ok: true, error: nil, data: tree))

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
    guard let targetEl = resolveSelector(root: appEl, selector: selector) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "SELECTOR_NOT_FOUND: \(selector)", data: nil))
        exit(4)
    }
    if (action == "AXReadValue" || action == "AXSetValue") && isSecureField(targetEl) {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "AX_SECURE_FIELD_BLOCKED", data: nil))
        exit(6)
    }
    if action == "AXReadValue" {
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

default:
    struct HelpInfo: Codable { let commands: [String] }
    printJSON(CommandResponse(ok: true, error: nil, data: HelpInfo(commands: ["check-permission [--prompt]", "list-apps", "dump --bundle-id <id> [--max-depth 5] [--max-nodes 400] [--include-values]", "perform --bundle-id <id> --selector <path> --action AXReadValue|AXPress|AXSetValue [--value <v>]"])))
}
