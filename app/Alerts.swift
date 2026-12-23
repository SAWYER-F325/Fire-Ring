import AppKit
import UserNotifications

/// 刘海之外的提醒：提示音和 macOS 系统通知。
///
/// 要不要提醒、用哪个声音、写什么字，都由后台按设置决定，这里只照做。
/// 原创音效随 App 放在 Resources/sounds，macOS 自带的直接用系统声音。
final class AlertCenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AlertCenter()

    /// 点了某条通知：打开对应的对话。
    var openSession: ((String) -> Void)?
    var openPanel: (() -> Void)?

    /// 额度恢复的通知上带的按钮：打开 Codex 对话并填好「继续」，由用户发送。
    private static let resumeID = "resume"

    private var playing: NSSound?
    private static let soundID = try! NSRegularExpression(pattern: "^(fr-[a-z]+|mac-[A-Za-z]+)$")

    func start() {
        UNUserNotificationCenter.current().delegate = self
        let resume = UNNotificationAction(identifier: Self.resumeID, title: "接着跑", options: [.foreground])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: Self.resumeID, actions: [resume], intentIdentifiers: []),
        ])
    }

    // MARK: 提示音

    func play(_ id: String, volume: Double) {
        guard volume > 0, Self.soundID.firstMatch(in: id, range: NSRange(id.startIndex..., in: id)) != nil else { return }
        var sound: NSSound?
        if id.hasPrefix("mac-") {
            sound = (NSSound(named: NSSound.Name(String(id.dropFirst(4))))?.copy() as? NSSound)
        } else if let url = Bundle.main.url(forResource: id, withExtension: "m4a", subdirectory: "sounds") {
            sound = NSSound(contentsOf: url, byReference: true)
        }
        guard let sound else {
            NSLog("Fire Ring: sound %@ not found", id)
            return
        }
        playing?.stop()
        sound.volume = Float(max(0, min(1, volume / 100)))
        sound.play()
        playing = sound
    }

    // MARK: 系统通知

    /// "granted"、"denied" 或 "unknown"（还没问过）。
    func permission(_ done: @escaping (String) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let value: String
            switch settings.authorizationStatus {
            case .authorized, .provisional: value = "granted"
            case .denied: value = "denied"
            default: value = "unknown"
            }
            DispatchQueue.main.async { done(value) }
        }
    }

    func requestPermission(_ done: @escaping (String, String?) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, error in
            let message = error?.localizedDescription
            if let message { NSLog("Fire Ring: notification permission failed: %@", message) }
            self.permission { done($0, message) }
        }
    }

    func openSettings() {
        let id = Bundle.main.bundleIdentifier ?? "dev.firering.app"
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=" + id) {
            NSWorkspace.shared.open(url)
        }
    }

    /// 发一条通知；没有权限就不发。声音由 Fire Ring 自己放，通知本身不带声音。
    func post(title: String, body: String, session: String?, resume: String? = nil) {
        permission { value in
            guard value == "granted" else { return }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            if let session { content.userInfo = ["session": session] }
            if let resume {
                content.userInfo["resume"] = resume
                content.categoryIdentifier = Self.resumeID
            }
            let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(request) { error in
                if let error { NSLog("Fire Ring: notification failed: %@", error.localizedDescription) }
            }
        }
    }

    /// 后台产生的一条提醒，或设置里的「试一下」。
    func deliver(_ body: [String: Any]) {
        let volume = (body["volume"] as? NSNumber)?.doubleValue ?? 60
        play(body["sound"] as? String ?? "none", volume: volume)
        if body["notify"] as? Bool == true {
            post(
                title: String((body["title"] as? String ?? "Fire Ring").prefix(120)),
                body: String((body["body"] as? String ?? "").prefix(240)),
                session: body["session"] as? String,
                resume: body["resume"] as? String
            )
        }
    }

    // Fire Ring 的设置窗口在前面时，通知也照常显示。
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        if response.actionIdentifier == Self.resumeID, let link = info["resume"] as? String,
           ResumeTask.isOurs(link) {
            DispatchQueue.main.async { ResumeTask.open(link) }
        } else if let session = info["session"] as? String {
            DispatchQueue.main.async { self.openSession?(session) }
        } else if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            // 手上的事、额度这些不属于哪个对话：点了就打开面板。
            DispatchQueue.main.async { self.openPanel?() }
        }
        completionHandler()
    }
}

/// 「接着跑」：打开 Codex 的对话并填好「继续」。它会替换那个对话里没发的草稿，
/// Fire Ring 又看不到有没有草稿，所以先问一声；勾了「以后不再问」才直接打开。
/// 通知、刘海和面板都走这里。
enum ResumeTask {
    private static let skipKey = "resume.skipWarning"

    /// 「重置设置」后重新开始问。
    static func askAgain() { UserDefaults.standard.removeObject(forKey: skipKey) }

    static func isOurs(_ link: String) -> Bool { link.hasPrefix("codex://threads/") }

    static func open(_ link: String) {
        guard isOurs(link), let url = URL(string: link) else { return }
        if UserDefaults.standard.bool(forKey: skipKey) {
            NSWorkspace.shared.open(url)
            return
        }
        let alert = NSAlert()
        alert.messageText = "打开对话，填好「继续」？"
        alert.informativeText = "发送由你来按。如果那个对话的输入框里有没发的草稿，会被「继续」替换掉，找不回来。"
        alert.addButton(withTitle: "接着跑")
        alert.addButton(withTitle: "只打开对话")
        alert.addButton(withTitle: "取消")
        alert.showsSuppressionButton = true
        alert.suppressionButton?.title = "以后不再问，直接填好"
        alert.window.level = .modalPanel
        NSApp.activate()
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            if alert.suppressionButton?.state == .on { UserDefaults.standard.set(true, forKey: skipKey) }
            NSWorkspace.shared.open(url)
        case .alertSecondButtonReturn:
            if let plain = URL(string: String(link.prefix { $0 != "?" })) { NSWorkspace.shared.open(plain) }
        default:
            break
        }
    }
}

/// 刘海所在的屏幕上，现在是不是一个全屏 App（看视频、全屏写代码）。
enum FullscreenWatch {
    static func isFullscreen(on screen: NSScreen) -> Bool {
        isFullscreen(frame: screen.frame, primaryHeight: NSScreen.screens.first?.frame.height ?? screen.frame.height)
    }

    /// Safe off the main thread: it takes the screen's geometry, not the NSScreen.
    static func isFullscreen(frame: CGRect, primaryHeight: CGFloat) -> Bool {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        else { return false }
        // 窗口位置用的是左上角为原点的坐标
        let target = CGRect(x: frame.minX, y: primaryHeight - frame.maxY, width: frame.width, height: frame.height)
        let mine = ProcessInfo.processInfo.processIdentifier
        for window in windows {
            guard (window[kCGWindowLayer as String] as? Int) == 0,
                  (window[kCGWindowOwnerPID as String] as? Int32) != mine,
                  let dict = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dict) else { continue }
            if abs(bounds.minX - target.minX) < 1, abs(bounds.minY - target.minY) < 1,
               abs(bounds.width - target.width) < 1, abs(bounds.height - target.height) < 1 {
                return true
            }
        }
        return false
    }
}
