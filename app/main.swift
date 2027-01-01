import AppKit
import Carbon
import QuartzCore
import WebKit

// Fire Ring — a notch-shaped island for Claude Code, Codex and DeepSeek Harness.
//
//   collapsed → hugs the notch; counts sit on the two wings
//   a turn ends → the bar grows downward into a card
//   click → opens that conversation
//
// The window is a borderless, non-activating NSPanel at menu-bar level hosting
// a WKWebView. The page is a fixed transparent canvas: only the shape drawn
// inside it animates, because resizing a WKWebView mid-animation stutters and
// flashes. The window keeps the canvas width but is only as tall as the bar
// needs while collapsed, so it does not sit over other apps. It grows to the
// full canvas the moment the pointer arrives or a card is about to open, and
// shrinks back only after the close animation is over. The page is pinned to
// the window's top-left (a flipped view), so resizing never moves it.
// Clicks pass through everything outside the shape.

final class Island: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private let canvas = NSSize(width: 560, height: 440)

    private var panel: NSPanel!
    private var webRoot: NSView!
    private var web: WKWebView!
    private var screen: NSScreen!

    private var notchWidth: CGFloat = 0
    private var leftWing: CGFloat = 0
    private var rightWing: CGFloat = 0
    private var barHeight: CGFloat = 32
    private var shapeSize = NSSize(width: 176, height: 32)
    private var windowHeight: CGFloat = 60
    private var shrinkWork: DispatchWorkItem?
    private let glowMargin: CGFloat = 28   // below the collapsed bar: its glow and shadow

    private var activity: NSObjectProtocol?
    private var statusItem: NSStatusItem?
    private var hoverTimer: Timer?
    private var pointerMonitors: [Any] = []
    private var lastHoverInside = false
    private var enclosedInside = false
    private var lastMousePoint = NSPoint(x: -1000, y: -1000)
    private var lastPointerSent: CFTimeInterval = 0
    private var watchdog: Timer?
    private var failedChecks = 0
    private var webCreatedAt: CFTimeInterval = 0
    private var screensSleptAt: CFTimeInterval = 0
    private var screensAsleep = false
    private var reloadBackoff: CFTimeInterval = 0
    private var nextReloadAt: CFTimeInterval = 0
    private var fullscreenTimer: Timer?
    private var lastFullscreen: Bool?
    private var islandSeen = "null"   // what the notch page has already shown, as JSON; the next page goes on from there
    private var fullscreenChecking = false
    private var alertSeq: Int?          // the last alert delivered (or already there at launch)
    private var alertTimer: Timer?
    private var hotKey: GlobalHotKey?

    private let settings = SettingsPanel()
    private let capture = CapturePanel()
    private let bridge = BridgeProcess()
    private lazy var preferences = PreferencesWindow(
        tokenScript: { [unowned self] in self.tokenScript() },
        quit: { [unowned self] in self.quit() },
        openPanel: { [unowned self] in self.togglePanelFromNotch() }
    )

    func quit() {
        bridge.stop()
        NSApp.terminate(nil)
    }

    @objc func quitFromMenu() {
        quit()
    }

    func applicationWillTerminate(_ notification: Notification) {
        hotKey?.unregister()
        bridge.stop()
    }

    /// Opening the app again (from Finder or Launchpad) shows its settings,
    /// since a menu-bar app has no window of its own to bring forward.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        preferences.show()
        return false
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // One Fire Ring at a time: a second copy hands over to the first.
        let mine = ProcessInfo.processInfo.processIdentifier
        if let other = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
            .first(where: { $0.processIdentifier != mine }) {
            other.activate()
            NSApp.terminate(nil)
            return
        }
        bridge.start()
        installMainMenu(quit: #selector(quitFromMenu), target: self)
        // A background-only floating panel is a prime candidate for App Nap,
        // which throttles CSS animations to a visibly low frame rate.
        activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep],
            reason: "notch island animation"
        )
        applyScreen()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )

        web = makeIslandWebView()

        panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: canvas),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.mainMenuWindow)) + 1)
        // canJoinAllApplications lets it join other apps' full-screen spaces as
        // part of them, instead of being added only after the swipe has finished.
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle, .canJoinAllApplications]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = true
        let root = FlippedView(frame: NSRect(origin: .zero, size: canvas))
        root.autoresizesSubviews = false
        webRoot = root
        root.addSubview(web)
        panel.contentView = root
        windowHeight = fittedHeight(for: shapeSize)
        positionCanvas()
        panel.orderFrontRegardless()

        loadIslandPage()

        setupStatusItem()
        setupCapture()
        hotKey = GlobalHotKey(actions: [
            .prefs: { [weak self] in
                self?.settings.close()
                self?.preferences.show()
            },
            .capture: { [weak self] in self?.openCapture() },
        ])
        startPointerTracking()
        startWatchdog()
        AlertCenter.shared.start()
        startAlertPolling()
        AlertCenter.shared.openSession = { [weak self] id in
            guard let data = try? JSONSerialization.data(withJSONObject: [id]),
                  let quoted = String(data: data, encoding: .utf8) else { return }
            self?.callJS("window.__openSession && window.__openSession(\(quoted)[0])")
        }
        AlertCenter.shared.openPanel = { [weak self] in self?.openPanelFromNotification() }
        startFullscreenWatch()
        // 提前把设置页加载好，第一次打开时直接是毛玻璃
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.preferences.prepare() }
        if !PreferencesWindow.onboarded {
            // First launch: open the guide once; its last step leads to Connections.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                self?.preferences.show(section: "guide")
                self?.postBridge("/config?onboarded=1")
            }
        }
    }

    /// The page hears from the bridge at least every 25 s, so a minute of
    /// silence means it is stuck: reload it. After the Mac wakes, ask again at
    /// once rather than trust a request that slept through the change.
    private func startWatchdog() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didWakeNotification, NSWorkspace.screensDidWakeNotification] {
            center.addObserver(self, selector: #selector(resync), name: name, object: nil)
        }
        center.addObserver(self, selector: #selector(screensSlept), name: NSWorkspace.screensDidSleepNotification, object: nil)
        watchdog = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            self?.checkPage()
        }
    }

    /// Seconds on a clock that keeps going while the Mac sleeps, which CACurrentMediaTime() does not.
    private static func clock() -> CFTimeInterval {
        CFTimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1_000_000_000
    }

    private func makeIslandWebView() -> WKWebView {
        let controller = WKUserContentController()
        controller.add(self, name: "ui")
        // A rebuilt page has to know it is hidden in full screen before it first draws, or it shows itself there.
        let geometry = "window.__NOTCH__ = \(notchGeometryJSON()); window.__FULLSCREEN__ = \(lastFullscreen ?? false); window.__SEEN__ = \(islandSeen);"
        controller.addUserScript(
            WKUserScript(source: geometry, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        controller.addUserScript(tokenScript())

        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.websiteDataStore = .nonPersistent()

        let view = AcceptsFirstMouseWebView(frame: NSRect(origin: .zero, size: canvas), configuration: config)
        view.setValue(false, forKey: "drawsBackground")
        view.allowsMagnification = false
        view.navigationDelegate = self
        webCreatedAt = Self.clock()
        return view
    }

    private func loadIslandPage() {
        guard let url = Bundle.main.url(forResource: "index", withExtension: "html") else {
            NSLog("Fire Ring: index.html missing")
            return
        }
        web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    /// Destroys the old WKWebView and builds a fresh one with a non-persistent
    /// data store, freeing any leaked WebContent process or detached compositor
    /// surface that a plain reload() cannot cure.
    private func rebuildIslandWebView(reason: String) {
        NSLog("Fire Ring: rebuilding island WebView (%@)", reason)
        if let old = web {
            old.stopLoading()
            old.navigationDelegate = nil
            old.configuration.userContentController.removeScriptMessageHandler(forName: "ui")
            old.removeFromSuperview()
        }
        let fresh = makeIslandWebView()
        web = fresh
        webRoot.addSubview(fresh)
        lastFullscreen = nil
        lastHoverInside = false
        enclosedInside = false
        failedChecks = 0
        loadIslandPage()
        if panel.alphaValue > 0 {
            panel.orderFrontRegardless()
        }
    }

    @objc private func screensSlept() {
        screensAsleep = true
        screensSleptAt = Self.clock()
        callJS("window.__setPaused && window.__setPaused(true)")
    }

    @objc private func resync() {
        let now = Self.clock()
        let sleptDuration = screensSleptAt > 0 ? (now - screensSleptAt) : 0
        screensAsleep = false
        screensSleptAt = 0
        // After a long sleep (>30 min) on an older WebView (>6 h), recycle cleanly
        // so WebKit's compositor layer and WebContent memory start fresh. Not while
        // the notch is put away: a reminder waiting to come back lives in the page.
        if panel.alphaValue > 0 && sleptDuration >= 1800 && (now - webCreatedAt) >= 21_600 {
            rebuildIslandWebView(reason: "long sleep wake refresh")
            settings.resync()
            return
        }
        callJS("window.__setPaused && window.__setPaused(false)")
        callJS("window.__resync && window.__resync()")
        if panel.alphaValue > 0 {
            panel.orderFrontRegardless()
        }
        settings.resync()
    }

    private func checkPage() {
        // A sleeping screen or a hidden window lets WebKit pause the page; that
        // silence is not a fault, and reloading would not cure it.
        guard !screensAsleep, panel.occlusionState.contains(.visible) else {
            failedChecks = 0
            return
        }
        let targetWeb = web
        web.evaluateJavaScript("window.__lastSync ? window.__lastSync() : -1") { [weak self] value, error in
            guard let self, self.web === targetWeb else { return }
            let silence = (value as? NSNumber)?.doubleValue ?? -1
            self.failedChecks = error == nil ? 0 : self.failedChecks + 1
            guard silence > 60_000 || self.failedChecks >= 3 else {
                // Cured only once the page has heard from the bridge, which it does at
                // least every 25 s; one just made is merely not silent for long yet.
                if silence >= 0 && silence < 30_000 && Self.clock() >= self.nextReloadAt {
                    self.reloadBackoff = 0
                }
                return
            }
            // A rebuild that does not cure it waits longer before the next one:
            // 1, 2, 4 ... up to 15 minutes.
            let now = Self.clock()
            guard now >= self.nextReloadAt else { return }
            self.reloadBackoff = min(max(self.reloadBackoff * 2, 60), 900)
            self.nextReloadAt = now + self.reloadBackoff
            NSLog("Fire Ring: page stuck (silent %.0f ms, %d failed checks), rebuilding", silence, self.failedChecks)
            self.rebuildIslandWebView(reason: "page stuck")
        }
    }

    /// 全屏 App 里刘海怎么显示由页面按设置决定；这里只告诉它现在是不是全屏。
    private func startFullscreenWatch() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didActivateApplicationNotification] {
            center.addObserver(self, selector: #selector(checkFullscreen), name: name, object: nil)
        }
        center.addObserver(self, selector: #selector(spaceChanged), name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
        fullscreenTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.checkFullscreen()
        }
    }

    // MARK: Alerts

    /// Sounds and notifications come straight from the bridge once a second,
    /// so they do not depend on the notch page, which macOS slows down while
    /// the notch is hidden (a full-screen app) or covered.
    private func startAlertPolling() {
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in self?.pollAlerts() }
        timer.tolerance = 0.2
        RunLoop.main.add(timer, forMode: .common)
        alertTimer = timer
    }

    private func pollAlerts() {
        BridgeToken.handOut()
        guard let request = Self.bridgeRequest("/alerts") else { return }
        Self.localSession.dataTask(with: request) { [weak self] data, _, _ in
            guard let data, let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let seq = (body["seq"] as? NSNumber)?.intValue else { return }
            let events = body["events"] as? [[String: Any]] ?? []
            DispatchQueue.main.async {
                guard let self else { return }
                // First look, or the bridge restarted: only alerts from now on.
                guard let last = self.alertSeq, seq >= last else { self.alertSeq = seq; return }
                for event in events {
                    guard let n = (event["seq"] as? NSNumber)?.intValue else { continue }
                    self.deliverAlert(seq: n, event: event, via: "App")
                }
            }
        }.resume()
    }

    private func deliverAlert(seq: Int, event: [String: Any], via: String) {
        if let last = alertSeq, seq <= last { return }
        alertSeq = seq
        AlertCenter.shared.deliver(event)
        let note = "[alert] 已发出 #\(seq)（\(via)）"
        if let encoded = note.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) { postBridge("/log?m=" + encoded) }
    }

    /// On a new space, bring the island forward at once rather than waiting
    /// for the system to place it.
    @objc private func spaceChanged() {
        guard let panel, panel.alphaValue > 0 else { return }
        panel.orderFrontRegardless()
    }

    /// Listing every window on screen takes a few milliseconds, so it runs off
    /// the main thread and never lands in the middle of an animation frame.
    @objc private func checkFullscreen() {
        guard let screen, !screensAsleep, !fullscreenChecking else { return }
        fullscreenChecking = true
        let frame = screen.frame
        let primaryHeight = NSScreen.screens.first?.frame.height ?? frame.height
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let now = FullscreenWatch.isFullscreen(frame: frame, primaryHeight: primaryHeight)
            DispatchQueue.main.async {
                guard let self else { return }
                self.fullscreenChecking = false
                guard now != self.lastFullscreen else { return }
                self.lastFullscreen = now
                self.callJS("window.__setFullscreen && window.__setFullscreen(\(now))")
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === web {
            lastFullscreen = nil   // 页面重新加载后，再告诉它一次
        } else if settings.owns(webView) {
            settings.didFinishLoad()
        }
    }

    /// If WebKit's page process dies, the window would stay blank until restart.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === web {
            rebuildIslandWebView(reason: "web content process terminated")
        } else if settings.owns(webView) {
            NSLog("Fire Ring: panel process ended, rebuilding")
            settings.rebuild(config: makePanelWebConfig(), delegate: self)
        } else {
            NSLog("Fire Ring: page process ended, reloading")
            webView.reload()
        }
    }

    private func applyScreen() {
        guard let target = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 }) ?? NSScreen.main else { return }
        screen = target
        barHeight = max(30, target.safeAreaInsets.top)
        if let left = target.auxiliaryTopLeftArea, let right = target.auxiliaryTopRightArea {
            leftWing = left.width
            rightWing = right.width
            notchWidth = target.frame.width - left.width - right.width
        } else {
            // No notch (or an external display): a centred bar that still works.
            notchWidth = 160
            leftWing = 0
            rightWing = 0
        }
    }

    @objc private func screensChanged() {
        applyScreen()
        callJS("window.__setGeometry && window.__setGeometry(\(notchGeometryJSON()))")
        positionCanvas()
        if panel.alphaValue > 0 {
            panel.orderFrontRegardless()
        }
    }

    /// Centred under the notch, flush with the top of the screen. The page sits
    /// at the window's top-left, so changing the height never moves it.
    private func positionCanvas() {
        guard let screen, let panel else { return }
        let origin = NSPoint(x: (screen.frame.midX - canvas.width / 2).rounded(), y: screen.frame.maxY - windowHeight)
        panel.setFrame(NSRect(origin: origin, size: NSSize(width: canvas.width, height: windowHeight)), display: false)
    }

    private func fittedHeight(for shape: NSSize) -> CGFloat {
        min(canvas.height, (shape.height + glowMargin).rounded(.up))
    }

    /// Full canvas, before anything starts to grow.
    private func expandWindow() {
        shrinkWork?.cancel()
        guard windowHeight < canvas.height else { return }
        windowHeight = canvas.height
        positionCanvas()
    }

    /// The page reports the shape's target size when an animation starts.
    /// Growing: make room now. Shrinking: wait until the animation is over.
    private func shapeChanged() {
        let target = fittedHeight(for: shapeSize)
        if target > windowHeight { expandWindow(); return }
        shrinkWork?.cancel()
        guard target < windowHeight else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let latest = self.fittedHeight(for: self.shapeSize)
            guard latest < self.windowHeight, !self.lastHoverInside else { return }
            self.windowHeight = latest
            self.positionCanvas()
        }
        shrinkWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)   // the page's longest shape animation is 420 ms
    }

    /// The bridge's shared secret, handed to the pages so a website cannot pose
    /// as them.
    private func tokenScript() -> WKUserScript {
        WKUserScript(
            source: "window.__BRIDGE_TOKEN__ = \"\(BridgeToken.current())\";",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
    }

    /// Every mouse move is handled as it happens, so the island follows the
    /// pointer without waiting for a timer. A window that never becomes key gets
    /// no hover events of its own, so these monitors are the source. The slow
    /// timer only catches the shape growing under a pointer that is not moving.
    private func startPointerTracking() {
        let moves: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged]
        if let monitor = NSEvent.addGlobalMonitorForEvents(matching: moves, handler: { [weak self] _ in
            self?.pointerChanged()
        }) { pointerMonitors.append(monitor) }
        if let monitor = NSEvent.addLocalMonitorForEvents(matching: moves, handler: { [weak self] event in
            self?.pointerChanged()
            return event
        }) { pointerMonitors.append(monitor) }
        hoverTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            self?.pointerChanged()
        }
    }

    private func shapeContains(_ point: NSPoint) -> Bool {
        guard let screen else { return false }
        let rect = NSRect(
            x: screen.frame.midX - shapeSize.width / 2,
            y: screen.frame.maxY - shapeSize.height,
            width: shapeSize.width,
            height: shapeSize.height
        )
        return rect.insetBy(dx: -2, dy: -2).contains(point)
    }

    private func pointerChanged() {
        guard !screensAsleep, let panel, panel.alphaValue > 0 else { return }
        let point = NSEvent.mouseLocation
        let moved = hypot(point.x - lastMousePoint.x, point.y - lastMousePoint.y) > 0.5
        lastMousePoint = point

        let inside = shapeContains(point)
        if panel.ignoresMouseEvents == inside { panel.ignoresMouseEvents = !inside }

        // CSS :hover does not fire here either, so the page lights its own rows.
        let now = CACurrentMediaTime()
        if inside && moved && now - lastPointerSent > 0.012 {
            lastPointerSent = now
            callJS("window.__pointer && window.__pointer(\(point.x - panel.frame.minX), \(panel.frame.maxY - point.y))")
        }

        // 黑条长大时把静止的指针圈进来，之后指针一动，才算真正的悬停。
        if inside && moved && enclosedInside {
            enclosedInside = false
            expandWindow()
            callJS("window.__setHover && window.__setHover(true)")
            return
        }
        guard inside != lastHoverInside else { return }

        // 只有指针自己移动进来的才算"悬停进入"。内容变化导致黑条变宽、
        // 把静止的指针圈进来时，不应该弹出刘海面板。
        if inside && !moved {
            lastHoverInside = true
            enclosedInside = true
            return
        }

        enclosedInside = false
        lastHoverInside = inside
        if inside { expandWindow() }
        callJS("window.__setHover && window.__setHover(\(inside))")
        if !inside { shapeChanged() }   // nothing opened: shrink back once the pointer leaves
    }

    /// The flame in the menu bar, beside the notch.
    private func setupStatusItem() {
        // A new icon lands at the far left, against the notch. Start it one slot
        // in; once dragged with ⌘, the system's remembered position wins.
        let positionKey = "NSStatusItem Preferred Position \(Self.statusItemName)"
        if UserDefaults.standard.object(forKey: positionKey) == nil {
            UserDefaults.standard.set(Self.initialStatusItemOffset, forKey: positionKey)
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.autosaveName = Self.statusItemName
        item.isVisible = true
        if let button = item.button {
            button.image = Self.flameIcon()
            button.toolTip = "Fire Ring"
            button.setAccessibilityIdentifier("FireRing.StatusItem")
            button.action = #selector(toggleSettings)
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        statusItem = item
        settings.load(config: makePanelWebConfig(), delegate: self)
    }

    private func makePanelWebConfig() -> WKWebViewConfiguration {
        let controller = WKUserContentController()
        controller.add(self, name: "panel")
        controller.addUserScript(tokenScript())
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.websiteDataStore = .nonPersistent()
        return config
    }

    private static let statusItemName = "FireFlame"
    private static let initialStatusItemOffset = 385.0

    /// One flame curve: control point, control point, end point.
    private typealias FlameCurve = (CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)

    /// Three flames nested inside each other, in a 24-unit grid with y running down.
    private static let flameLayers: [(color: NSColor, start: NSPoint, curves: [FlameCurve])] = [
        (
            NSColor(srgbRed: 0.878, green: 0.137, blue: 0.110, alpha: 1),
            NSPoint(x: 12, y: 1),
            [
                (13.2, 5.5, 20, 9, 20, 15.5), (20, 20, 16.4, 23, 12, 23), (7.6, 23, 4, 20, 4, 15.5),
                (4, 12.5, 5.6, 10, 7.5, 8.5), (7.9, 10.3, 8.7, 11.3, 9.9, 11.8), (9.5, 7.8, 10.4, 4, 12, 1),
            ]
        ),
        (
            NSColor(srgbRed: 1.000, green: 0.478, blue: 0.169, alpha: 1),
            NSPoint(x: 12.5, y: 8),
            [
                (13.3, 11, 17, 13, 17, 17), (17, 20.2, 14.8, 22.3, 12, 22.3), (9.2, 22.3, 7, 20.2, 7, 17.2),
                (7, 15.4, 7.9, 14, 9, 13), (9.3, 14.2, 9.8, 14.9, 10.7, 15.3), (10.5, 12.6, 11.2, 10, 12.5, 8),
            ]
        ),
        (
            NSColor(srgbRed: 1.000, green: 0.847, blue: 0.290, alpha: 1),
            NSPoint(x: 12.3, y: 14.5),
            [
                (12.8, 16.2, 14.7, 17.2, 14.7, 19.2), (14.7, 20.8, 13.5, 21.8, 12, 21.8),
                (10.5, 21.8, 9.3, 20.8, 9.3, 19.3), (9.3, 17.7, 11.6, 16.5, 12.3, 14.5),
            ]
        ),
    ]

    /// Red outside, orange inside it, a yellow heart. Not a template image, or
    /// the menu bar would flatten it to one colour.
    private static func flameIcon() -> NSImage {
        let side: CGFloat = 18
        let image = NSImage(size: NSSize(width: side, height: side), flipped: true) { _ in
            let scale = NSAffineTransform()
            scale.scale(by: side / 24)
            scale.concat()
            for layer in flameLayers {
                let path = NSBezierPath()
                path.move(to: layer.start)
                for (x1, y1, x2, y2, x, y) in layer.curves {
                    path.curve(to: NSPoint(x: x, y: y), controlPoint1: NSPoint(x: x1, y: y1), controlPoint2: NSPoint(x: x2, y: y2))
                }
                path.close()
                layer.color.setFill()
                path.fill()
            }
            return true
        }
        image.isTemplate = false
        image.accessibilityDescription = "Fire Ring"
        return image
    }

    @objc private func toggleSettings() {
        guard let button = statusItem?.button else { return }
        // 右键，或按住 control 点：弹出菜单。左键照常打开菜单栏面板。
        if let event = NSApp.currentEvent,
           event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            showStatusMenu()
            return
        }
        settings.toggle(relativeTo: button)
    }

    private func setupCapture() {
        let controller = WKUserContentController()
        controller.add(self, name: "capture")
        controller.addUserScript(
            WKUserScript(source: "window.__NOTCH__ = \(notchGeometryJSON());", injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        controller.addUserScript(tokenScript())
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.websiteDataStore = .nonPersistent()
        capture.load(config: config, delegate: self)
    }

    /// 随手记：从快捷键、刘海、菜单栏右键菜单打开。
    @objc func openCapture() {
        settings.close()
        guard let screen else { return }
        capture.toggle(on: screen)
    }

    private func togglePanelFromNotch() {
        if let button = statusItem?.button {
            settings.toggle(relativeTo: button, fromClick: false)
        } else {
            preferences.show()
        }
    }

    /// 点了系统通知：面板已经开着就留着，不能像点图标那样把它关掉。
    private func openPanelFromNotification() {
        if !settings.isOpen { togglePanelFromNotch() }
    }

    // MARK: 右键菜单

    private static let bridgeURL = "http://127.0.0.1:47821"

    /// Every call to the bridge carries the token: the loopback port is shared by
    /// all accounts on this Mac, so the bridge answers nothing without it, and nil
    /// comes back here while our bridge does not hold the port.
    static func bridgeRequest(_ path: String, method: String = "GET") -> URLRequest? {
        let token = BridgeToken.current()
        guard !token.isEmpty, let url = URL(string: bridgeURL + path) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(token, forHTTPHeaderField: "X-Bridge-Token")
        return request
    }

    /// 只连本机后台，不经过任何代理。
    private static let localSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.timeoutIntervalForRequest = 1
        return URLSession(configuration: config)
    }()

    /// The bridge's answers as JSON text, "null" for one that does not come in time.
    static func latest(_ paths: [String], _ done: @escaping ([String]) -> Void) {
        var texts = [String](repeating: "null", count: paths.count)
        let group = DispatchGroup()
        for (index, path) in paths.enumerated() {
            guard var request = bridgeRequest(path) else { continue }
            request.timeoutInterval = 0.5
            group.enter()
            localSession.dataTask(with: request) { data, _, _ in
                // Checked to be JSON: it goes into a script as it is.
                let valid = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } is [String: Any]
                let text = valid ? data.flatMap { String(data: $0, encoding: .utf8) } : nil
                DispatchQueue.main.async {
                    if let text { texts[index] = text }
                    group.leave()
                }
            }.resume()
        }
        group.notify(queue: .main) { done(texts) }
    }

    private func showStatusMenu() {
        settings.close()
        guard let request = Self.bridgeRequest("/state") else { return popStatusMenu(counts: nil) }
        Self.localSession.dataTask(with: request) { [weak self] data, _, _ in
            var counts: (waiting: Int, running: Int)?
            if let data, let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let sessions = body["sessions"] as? [[String: Any]] {
                let status = sessions.compactMap { $0["status"] as? String }
                counts = (status.filter { $0 == "waiting" }.count, status.filter { $0 == "running" }.count)
            }
            DispatchQueue.main.async { self?.popStatusMenu(counts: counts) }
        }.resume()
    }

    private func popStatusMenu(counts: (waiting: Int, running: Int)?) {
        guard let item = statusItem else { return }
        let menu = NSMenu()
        menu.autoenablesItems = false
        if let counts {
            let text = counts.waiting + counts.running == 0
                ? "没有在等你或在跑的任务"
                : "\(counts.waiting) 个在等你 · \(counts.running) 个在跑"
            let status = NSMenuItem(title: text, action: nil, keyEquivalent: "")
            status.isEnabled = false
            menu.addItem(status)
            menu.addItem(.separator())
        }

        menu.addItem(menuItem("记一件事…", #selector(openCapture)))
        menu.addItem(.separator())

        let alerts = FireRingPaths.readConfig()["alerts"] as? [String: Any]
        let mute = menuItem("静音", #selector(toggleMute))
        mute.state = alerts?["muted"] as? Bool == true ? .on : .off
        menu.addItem(mute)
        let pausedUntil = (alerts?["pausedUntil"] as? NSNumber)?.doubleValue ?? 0
        if pausedUntil > Date().timeIntervalSince1970 * 1000 {
            let until = Date(timeIntervalSince1970: pausedUntil / 1000)
            let format = DateFormatter()
            format.locale = Locale(identifier: "zh_CN")
            format.dateFormat = Calendar.current.isDateInToday(until) ? "HH:mm" : "明天 HH:mm"
            let note = NSMenuItem(title: "提醒已暂停，\(format.string(from: until)) 恢复", action: nil, keyEquivalent: "")
            note.isEnabled = false
            menu.addItem(note)
            menu.addItem(menuItem("现在恢复提醒", #selector(resumeAlerts)))
        } else {
            let pause = NSMenuItem(title: "暂停提醒", action: nil, keyEquivalent: "")
            let sub = NSMenu()
            sub.addItem(menuItem("1 小时", #selector(pauseAlertsHour)))
            sub.addItem(menuItem("到明天早上", #selector(pauseAlertsTomorrow)))
            pause.submenu = sub
            menu.addItem(pause)
        }
        menu.addItem(.separator())
        menu.addItem(menuItem("设置…", #selector(openPreferencesFromMenu), key: ","))
        menu.addItem(menuItem("检查更新…", #selector(checkUpdatesFromMenu)))
        menu.addItem(.separator())
        menu.addItem(menuItem("退出 Fire Ring", #selector(quitFromMenu), key: "q"))

        item.menu = menu
        item.button?.performClick(nil)   // 弹出菜单，菜单关掉后再拿掉，左键仍然打开面板
        item.menu = nil
    }

    private func menuItem(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    private func postBridge(_ path: String, json: [String: Any]? = nil) {
        guard var request = Self.bridgeRequest(path, method: "POST") else { return }
        if let json { request.httpBody = try? JSONSerialization.data(withJSONObject: json) }
        Self.localSession.dataTask(with: request).resume()
    }

    /// 只关声音，刘海和通知照常。
    @objc private func toggleMute(_ item: NSMenuItem) {
        postBridge("/alerts/prefs", json: ["muted": item.state != .on])
    }

    @objc private func pauseAlertsHour() {
        postBridge("/alerts/prefs", json: ["pausedUntil": (Date().timeIntervalSince1970 + 3600) * 1000])
    }

    @objc private func pauseAlertsTomorrow() {
        let calendar = Calendar.current
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: Date()) ?? Date()
        let morning = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        postBridge("/alerts/prefs", json: ["pausedUntil": morning.timeIntervalSince1970 * 1000])
    }

    @objc private func resumeAlerts() {
        postBridge("/alerts/prefs", json: ["pausedUntil": 0])
    }

    @objc private func openPreferencesFromMenu() {
        preferences.show()
    }

    @objc private func checkUpdatesFromMenu() {
        postBridge("/update/check")
        preferences.show(section: "update")
    }

    private func notchGeometryJSON() -> String {
        let payload: [String: Any] = [
            "notchWidth": Double(notchWidth),
            "leftWing": Double(leftWing),
            "rightWing": Double(rightWing),
            "barHeight": Double(barHeight),
            "screenWidth": Double(screen.frame.width),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }

    /// `open` hands the deep link to whichever app owns it and brings that app
    /// forward. An already running app is raised directly, because macOS may
    /// refuse a plain open request from a background app.
    private func raise(bundle: String) {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return }
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first {
            NSApp.yieldActivation(to: running)
            running.unhide()
            running.activate(options: [.activateAllWindows])
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: configuration, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
        switch kind {
        case "shape":
            let width = (body["width"] as? NSNumber)?.doubleValue ?? Double(shapeSize.width)
            let height = (body["height"] as? NSNumber)?.doubleValue ?? Double(shapeSize.height)
            shapeSize = NSSize(width: width, height: height)
            shapeChanged()
            pointerChanged()
        case "hide":
            // Keep the panel on screen but invisible: an ordered-out WebView is
            // throttled by macOS and its timers stop, so it would never notice
            // being switched back on.
            panel.ignoresMouseEvents = true
            panel.alphaValue = 0
        case "show":
            panel.alphaValue = 1
            panel.orderFrontRegardless()
        case "alert":
            // The notch page forwards alerts too; whichever arrives first plays.
            if let seq = (body["seq"] as? NSNumber)?.intValue { deliverAlert(seq: seq, event: body, via: "刘海页面") }
            else { AlertCenter.shared.deliver(body) }
        case "seen":
            let seen = body["seen"] as? [String: Any]
            islandSeen = seen.flatMap { try? JSONSerialization.data(withJSONObject: $0) }.flatMap { String(data: $0, encoding: .utf8) } ?? "null"
        case "burn":
            // 清除时的燃烧声：单条「余烬」，全部「呼燃」。音量和静音跟提示音一致。
            let alerts = FireRingPaths.readConfig()["alerts"] as? [String: Any]
            let muted = alerts?["muted"] as? Bool ?? false
            let volume = muted ? 0 : (alerts?["volume"] as? NSNumber)?.doubleValue ?? 60
            AlertCenter.shared.play(body["scope"] as? String == "all" ? "fr-blaze" : "fr-singe", volume: volume)
        case "closePanel":
            settings.close()
        case "capture":
            openCapture()
        case "captureClose":
            capture.close()
        case "captureHeight":
            if let height = (body["height"] as? NSNumber)?.doubleValue { capture.setHeight(CGFloat(height)) }
        case "captureReady":
            capture.pageReady()
        case "openPanel":
            togglePanelFromNotch()
        case "loginPrompt":
            LoginItem.answer(body["choice"] as? String ?? "")
        case "openPreferences":
            settings.close()
            preferences.show(section: body["section"] as? String)
        case "panelSize":
            if let height = (body["height"] as? NSNumber)?.doubleValue { settings.setContentHeight(CGFloat(height)) }
        case "openURL":
            if let text = body["url"] as? String, let url = URL(string: text) { NSWorkspace.shared.open(url) }
        case "resume":
            // 等面板和刘海先收起，再问
            if let link = body["url"] as? String { DispatchQueue.main.async { ResumeTask.open(link) } }
        case "openApp":
            if let bundle = body["bundle"] as? String { raise(bundle: bundle) }
        case "terminal":
            if let command = body["command"] as? String {
                let escaped = command.replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "\"", with: "\\\"")
                let script = "tell application \"Terminal\" to do script \"cd ~; " + escaped + "\"\nactivate application \"Terminal\""
                var error: NSDictionary?
                NSAppleScript(source: script)?.executeAndReturnError(&error)
            }
        case "focus":
            if let url = URL(string: "dsh://open") { NSWorkspace.shared.open(url) }
        default:
            break
        }
    }
}

extension Island {
    func callJS(_ script: String) {
        web.evaluateJavaScript(script, completionHandler: nil)
    }
}

/// The menu-bar panel: system glass that springs out of the flame.
final class SettingsPanel {
    private let width: CGFloat = 320
    private let sideMargin: CGFloat = 32   // room for the overshoot and the shadow
    private let topMargin: CGFloat = 8
    private let bottomMargin: CGFloat = 48
    private let cornerRadius: CGFloat = 22

    private let window = KeyablePanel(
        contentRect: NSRect(x: 0, y: -2000, width: 384, height: 756),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    private let card = NSView()
    private let edgeOutline = CAShapeLayer()
    private let edgeSheen = CAGradientLayer()
    private let edgeSheenMask = CAShapeLayer()
    private let edgeBevel = CAShapeLayer()
    private let edgeRim = CAGradientLayer()
    private let edgeRimMask = CAShapeLayer()
    private var web: WKWebView?
    private let maxContentHeight: CGFloat = 1100  // the page stays this size; the window follows the card
    private var availableHeight: CGFloat = 700    // what fits below the menu bar on this screen
    private var height: CGFloat = 340
    private var heightTarget: CGFloat = 340
    private var heightTween: Timer?
    private var tweenFrom: CGFloat = 340
    private var tweenStart: CFTimeInterval = 0
    private var anchorX: CGFloat = 160
    private(set) var isOpen = false
    private var isOpening = false
    private var openGeneration = 0
    private var lastClosedByOutsideClickAt: CFTimeInterval = 0
    private var clickMonitors: [Any] = []
    private weak var anchorButton: NSStatusBarButton?
    private weak var clipView: NSView?

    func owns(_ webView: WKWebView) -> Bool {
        webView === web
    }

    func didFinishLoad() {
        guard isOpen, let web else { return }
        prepare(web) { [weak self] in
            let open = self?.isOpen ?? false
            web.evaluateJavaScript(open ? "window.__onOpen && window.__onOpen()" : "window.__setPanelVisible && window.__setPanelVisible(false)", completionHandler: nil)
        }
    }

    func resync() {
        guard isOpen else { return }
        web?.evaluateJavaScript("window.__resync && window.__resync()", completionHandler: nil)
    }

    func rebuild(config: WKWebViewConfiguration, delegate: WKNavigationDelegate) {
        openGeneration += 1
        isOpening = false
        let preservedFrame = web?.frame ?? NSRect(
            x: 0,
            y: (clipView?.bounds.height ?? maxContentHeight) - maxContentHeight,
            width: width,
            height: maxContentHeight
        )
        if let old = web {
            old.stopLoading()
            old.navigationDelegate = nil
            old.configuration.userContentController.removeScriptMessageHandler(forName: "panel")
            old.removeFromSuperview()
        }
        let fresh = AcceptsFirstMouseWebView(frame: preservedFrame, configuration: config)
        fresh.setValue(false, forKey: "drawsBackground")
        fresh.navigationDelegate = delegate
        fresh.autoresizingMask = [.minYMargin]
        clipView?.addSubview(fresh)
        web = fresh
        if !isOpen {
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.orderFrontRegardless()
        }
        if let url = Bundle.main.url(forResource: "panel", withExtension: "html") {
            fresh.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        if !isOpen {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard let self, !self.isOpen else { return }
                self.window.orderOut(nil)
            }
        }
    }

    func load(config: WKWebViewConfiguration, delegate: WKNavigationDelegate) {
        // The window is only as tall as the card needs (plus its shadow), so the
        // empty space below the card never catches clicks meant for other apps.
        window.setContentSize(NSSize(width: width + sideMargin * 2, height: windowHeight(for: height)))
        window.isFloatingPanel = true
        window.level = .popUpMenu
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.backgroundColor = .clear
        window.isOpaque = false
        window.hasShadow = false
        window.hidesOnDeactivate = false
        window.animationBehavior = .none
        window.appearance = FireRingTheme.appearance

        let web = AcceptsFirstMouseWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.navigationDelegate = delegate
        self.web = web

        // The page never resizes: it stays full height, pinned to the top, and
        // the glass reveals as much of it as the content needs.
        let full = NSRect(x: 0, y: 0, width: width, height: maxContentHeight)
        let clip = NSView(frame: full)
        clip.clipsToBounds = true
        clip.autoresizingMask = [.width, .height]
        web.frame = full
        web.autoresizingMask = [.minYMargin]
        clip.addSubview(web)
        clipView = clip

        let surface = makeGlass(frame: full, cornerRadius: cornerRadius, material: .popover, content: clip)
        surface.autoresizingMask = [.width, .height]

        card.wantsLayer = true
        card.addSubview(surface)
        card.layer?.shadowColor = NSColor.black.cgColor
        card.layer?.shadowOpacity = 0.35
        card.layer?.shadowRadius = 22
        card.layer?.shadowOffset = CGSize(width: 0, height: -10)
        buildEdge()

        let root = NSView()
        root.wantsLayer = true
        root.addSubview(card)
        window.contentView = root
        applySize()

        // WebKit will not start a page in a view that has never been on screen.
        // Showing it once, invisibly, also means the height is known before the
        // first real open.
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        if let url = Bundle.main.url(forResource: "panel", withExtension: "html") {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self, !self.isOpen else { return }
            self.window.orderOut(nil)
        }
    }

    /// The page's `--spring` curve, so the glass and the list move together.
    private static let springStops: [CGFloat] = [
        0, 0.058, 0.194, 0.361, 0.529, 0.679, 0.802, 0.897, 0.964, 1.007,
        1.032, 1.044, 1.046, 1.042, 1.035, 1.028, 1.02, 1.013, 1.008, 1,
    ]
    private static let heightTweenDuration: CFTimeInterval = 0.42

    private static func spring(_ progress: CGFloat) -> CGFloat {
        let position = min(max(progress, 0), 1) * CGFloat(springStops.count - 1)
        let index = min(Int(position), springStops.count - 2)
        return springStops[index] + (springStops[index + 1] - springStops[index]) * (position - CGFloat(index))
    }

    func setContentHeight(_ requested: CGFloat) {
        let next = min(requested, availableHeight, maxContentHeight)   // never taller than the screen allows
        guard next > 0, next != heightTarget else { return }
        heightTarget = next
        guard isOpen else {
            jumpToHeight(next)
            return
        }
        tweenFrom = height
        tweenStart = CACurrentMediaTime()
        fitWindow(to: max(height, next), growOnly: true)
        guard heightTween == nil else { return }
        let timer = Timer(timeInterval: 1.0 / 120, repeats: true) { [weak self] _ in self?.stepHeight() }
        RunLoop.main.add(timer, forMode: .common)
        heightTween = timer
    }

    private func stepHeight() {
        let progress = CGFloat((CACurrentMediaTime() - tweenStart) / Self.heightTweenDuration)
        height = tweenFrom + (heightTarget - tweenFrom) * Self.spring(progress)
        applySize()
        if progress >= 1 {
            heightTween?.invalidate()
            heightTween = nil
            fitWindow(to: heightTarget)
        }
    }

    private func jumpToHeight(_ next: CGFloat) {
        heightTween?.invalidate()
        heightTween = nil
        heightTarget = next
        height = next
        fitWindow(to: next)
        applySize()
    }

    /// Room for the card at this height, its springy overshoot and its shadow.
    private func windowHeight(for cardHeight: CGFloat) -> CGFloat {
        (cardHeight * 1.06 + topMargin + bottomMargin).rounded(.up)
    }

    /// Resizes the window around the card, keeping its top edge where it is.
    private func fitWindow(to cardHeight: CGFloat, growOnly: Bool = false) {
        let next = windowHeight(for: cardHeight)
        let frame = window.frame
        guard next != frame.height, !(growOnly && next < frame.height) else { return }
        window.setFrame(NSRect(x: frame.minX, y: frame.maxY - next, width: frame.width, height: next), display: false)
        applySize()
    }

    private func applySize() {
        card.frame = NSRect(x: sideMargin, y: window.frame.height - topMargin - height, width: width, height: height)
        card.subviews.first?.frame = card.bounds
        card.layer?.shadowPath = roundedPath(inset: 0)
        layoutEdge()
    }

    private func roundedPath(inset: CGFloat) -> CGPath {
        let radius = max(0, cornerRadius - inset)
        return CGPath(
            roundedRect: card.bounds.insetBy(dx: inset, dy: inset),
            cornerWidth: radius,
            cornerHeight: radius,
            transform: nil
        )
    }

    /// What makes it read as a slab of glass rather than a flat sheet: light
    /// catching one corner of the rim, a thin bevel inside it, a soft sheen
    /// across the top, and a dark hairline separating it from what is behind.
    private func buildEdge() {
        guard let layer = card.layer else { return }
        let white = { (alpha: CGFloat) in NSColor.white.withAlphaComponent(alpha).cgColor }

        edgeOutline.fillColor = nil
        edgeOutline.strokeColor = NSColor.black.withAlphaComponent(0.32).cgColor
        edgeOutline.lineWidth = 0.75

        edgeSheen.colors = [white(0.16), white(0.04), white(0)]
        edgeSheen.locations = [0, 0.22, 0.5]
        edgeSheen.startPoint = CGPoint(x: 0.5, y: 1)
        edgeSheen.endPoint = CGPoint(x: 0.5, y: 0)
        edgeSheenMask.fillColor = NSColor.black.cgColor
        edgeSheen.mask = edgeSheenMask

        edgeBevel.fillColor = nil
        edgeBevel.strokeColor = white(0.09)
        edgeBevel.lineWidth = 0.75

        edgeRim.colors = [white(0.78), white(0.22), white(0.08), white(0.16), white(0.46)]
        edgeRim.locations = [0, 0.3, 0.55, 0.75, 1]
        edgeRim.startPoint = CGPoint(x: 0, y: 1)
        edgeRim.endPoint = CGPoint(x: 1, y: 0)
        edgeRimMask.fillColor = nil
        edgeRimMask.strokeColor = NSColor.black.cgColor
        edgeRimMask.lineWidth = 1.25
        edgeRim.mask = edgeRimMask

        for (index, part) in [edgeOutline, edgeSheen, edgeBevel, edgeRim].enumerated() {
            part.zPosition = CGFloat(10 + index)
            layer.addSublayer(part)
        }
    }

    private func layoutEdge() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for part in [edgeOutline, edgeSheen, edgeBevel, edgeRim, edgeSheenMask, edgeRimMask] { part.frame = card.bounds }
        edgeOutline.path = roundedPath(inset: -0.375)
        edgeSheenMask.path = roundedPath(inset: 0)
        edgeBevel.path = roundedPath(inset: 1.75)
        edgeRimMask.path = roundedPath(inset: 0.625)
        CATransaction.commit()
    }

    private func position(below button: NSStatusBarButton) {
        let mouse = NSEvent.mouseLocation
        let activeScreen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main
        if let buttonWindow = button.window {
            let rect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
            // An icon hidden by a menu bar manager or pushed behind the notch may report
            // zero width or coordinates off any display; anchor cleanly near top-right then.
            let host = rect.width > 1 ? NSScreen.screens.first { $0.frame.contains(NSPoint(x: rect.midX, y: rect.midY)) } : nil
            let visible = (host ?? activeScreen)?.visibleFrame ?? rect
            let iconX = host == nil ? visible.maxX - width / 2 - 12 : rect.midX
            let cardX = min(max(iconX - width / 2, visible.minX + 8), visible.maxX - width - 8)
            let top = host == nil ? visible.maxY - 6 : min(rect.minY - 6, visible.maxY - 6)
            anchorX = iconX - cardX
            availableHeight = max(240, min(maxContentHeight, top - visible.minY - 12))
            window.setFrameTopLeftPoint(NSPoint(x: cardX - sideMargin, y: top + topMargin))
            return
        }
        guard let visible = activeScreen?.visibleFrame else { return }
        let cardX = max(visible.minX + 8, visible.maxX - width - 12)
        let top = visible.maxY - 6
        anchorX = width / 2
        availableHeight = max(240, min(maxContentHeight, top - visible.minY - 12))
        window.setFrameTopLeftPoint(NSPoint(x: cardX - sideMargin, y: top + topMargin))
    }

    func toggle(relativeTo button: NSStatusBarButton, fromClick: Bool = true) {
        if isOpen {
            close()
            return
        }
        if fromClick {
            let now = CACurrentMediaTime()
            if now - lastClosedByOutsideClickAt < 0.35 {
                lastClosedByOutsideClickAt = 0
                return
            }
        }
        guard !isOpening, let web else { return }
        // Choose the category and size first, so it opens already the right height.
        isOpening = true
        openGeneration += 1
        let gen = openGeneration
        let targetWeb = web
        window.appearance = FireRingTheme.appearance
        position(below: button)
        prepare(targetWeb) { [weak self] in
            guard let self else { return }
            guard self.openGeneration == gen, self.web === targetWeb else {
                // Closed again meanwhile. Another opening under way needs the page awake.
                if !self.isOpening && !self.isOpen {
                    targetWeb.evaluateJavaScript("window.__setPanelVisible && window.__setPanelVisible(false)", completionHandler: nil)
                }
                return
            }
            self.isOpening = false
            self.open(relativeTo: button)
        }
    }

    /// Readies the page to be seen, and the card to be as tall. The page does not
    /// follow the bridge while closed, so it is handed what there is to show.
    private func prepare(_ page: WKWebView, then done: @escaping () -> Void) {
        let ask = LoginItem.shouldAsk ? "true" : "false"
        Island.latest(["/state", "/quota"]) { [weak self] latest in
            guard let self else { return }
            page.evaluateJavaScript("window.__setLoginAsk && window.__setLoginAsk(\(ask)); window.__prepareOpen && window.__prepareOpen(\(Int(self.availableHeight)), \(latest[0]), \(latest[1]))") { [weak self] value, _ in
                if let self, self.web === page, let next = value as? NSNumber, next.doubleValue > 0 { self.jumpToHeight(CGFloat(next.doubleValue)) }
                done()
            }
        }
    }

    /// The scale about the top of the card, under the flame.
    private func scaled(_ scale: CGFloat) -> CATransform3D {
        let tx = anchorX, ty = height
        var m = CATransform3DMakeTranslation(-tx, -ty, 0)
        m = CATransform3DConcat(m, CATransform3DMakeScale(scale, scale, 1))
        return CATransform3DConcat(m, CATransform3DMakeTranslation(tx, ty, 0))
    }

    private func open(relativeTo button: NSStatusBarButton) {
        guard let layer = card.layer else { return }
        anchorButton = button
        position(below: button)
        isOpen = true
        layer.removeAllAnimations()
        window.alphaValue = 1
        window.ignoresMouseEvents = false
        window.orderFrontRegardless()
        window.makeKey()
        web?.evaluateJavaScript("window.__onOpen && window.__onOpen()", completionHandler: nil)

        // A damped spring, sampled exactly so the overshoot is the same every time.
        let start: CGFloat = 0.78
        let stiffness = 260.0
        let damping = 0.42
        let omega = stiffness.squareRoot()
        let damped = omega * (1 - damping * damping).squareRoot()
        let duration = 0.62
        let steps = 48
        var values: [NSValue] = []
        var times: [NSNumber] = []
        for i in 0...steps {
            let t = duration * Double(i) / Double(steps)
            let decay = exp(-damping * omega * t)
            let wave = cos(damped * t) + damping * omega / damped * sin(damped * t)
            let scale = 1 - (1 - start) * CGFloat(decay * wave)
            values.append(NSValue(caTransform3D: scaled(scale)))
            times.append(NSNumber(value: Double(i) / Double(steps)))
        }
        let spring = CAKeyframeAnimation(keyPath: "transform")
        spring.values = values
        spring.keyTimes = times
        spring.calculationMode = .linear
        spring.duration = duration
        layer.add(spring, forKey: "open")

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.duration = 0.14
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(fade, forKey: "fadeIn")

        watchOutsideClicks()
    }

    func close(byOutsideClick: Bool = false) {
        openGeneration += 1
        isOpening = false
        guard isOpen, let layer = card.layer else { return }
        isOpen = false
        if byOutsideClick { lastClosedByOutsideClickAt = CACurrentMediaTime() }
        clickMonitors.forEach(NSEvent.removeMonitor)
        clickMonitors = []
        web?.evaluateJavaScript("window.__setPanelVisible && window.__setPanelVisible(false)", completionHandler: nil)
        layer.removeAllAnimations()

        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak self] in
            guard let self, !self.isOpen else { return }
            self.window.alphaValue = 0
            self.window.ignoresMouseEvents = true
            self.window.orderOut(nil)
            layer.removeAllAnimations()
        }
        let shrink = CABasicAnimation(keyPath: "transform")
        shrink.toValue = NSValue(caTransform3D: scaled(0.88))
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.toValue = 0
        for animation in [shrink, fade] {
            animation.duration = 0.18
            animation.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
            animation.fillMode = .forwards
            animation.isRemovedOnCompletion = false
        }
        layer.add(shrink, forKey: "closeTransform")
        layer.add(fade, forKey: "closeFade")
        CATransaction.commit()
    }

    private func isPointOnAnchorButton(_ point: NSPoint) -> Bool {
        guard let button = anchorButton, let buttonWindow = button.window else { return false }
        let rect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
        guard rect.width > 1, rect.height > 1 else { return false }
        return rect.insetBy(dx: -4, dy: -4).contains(point)
    }

    private func watchOutsideClicks() {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown]
        if let monitor = NSEvent.addGlobalMonitorForEvents(matching: clicks, handler: { [weak self] _ in
            guard let self else { return }
            if self.isPointOnAnchorButton(NSEvent.mouseLocation) { return }
            self.close(byOutsideClick: true)
        }) { clickMonitors.append(monitor) }
        if let monitor = NSEvent.addLocalMonitorForEvents(matching: clicks, handler: { [weak self] event in
            guard let self else { return event }
            if event.window === self.window {
                // The margin around the card belongs to this window but looks like nothing.
                if !self.card.frame.contains(event.locationInWindow) { self.close(byOutsideClick: true) }
            } else if event.window !== self.anchorButton?.window {
                // Another window of this app, the notch above all, is "elsewhere" too.
                // The flame is left alone, so its own click still toggles the panel.
                self.close(byOutsideClick: true)
            }
            return event
        }) { clickMonitors.append(monitor) }
    }
}


/// 随手记：快捷键按下后，刘海往下长出一行输入框。写完回车就收起，焦点不离开
/// 原来的软件（窗口不激活 App，只接收键盘）。页面自己把这件事交给后台。
final class CapturePanel {
    private let width: CGFloat = 480
    private var height: CGFloat = 150
    private let window = KeyablePanel(
        contentRect: NSRect(x: 0, y: -2000, width: 480, height: 150),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    private var web: WKWebView?
    private(set) var isOpen = false
    private var monitors: [Any] = []
    private var screen: NSScreen?

    func load(config: WKWebViewConfiguration, delegate: WKNavigationDelegate) {
        window.isFloatingPanel = true
        // Above the notch island, which sits one level over the menu bar.
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.mainMenuWindow)) + 2)
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.backgroundColor = .clear
        window.isOpaque = false
        window.hasShadow = false
        window.hidesOnDeactivate = false
        window.animationBehavior = .none

        let web = AcceptsFirstMouseWebView(frame: NSRect(x: 0, y: 0, width: width, height: 400), configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.navigationDelegate = delegate
        self.web = web
        let root = FlippedView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        root.autoresizesSubviews = false
        root.addSubview(web)
        window.contentView = root
        // Shown once, invisibly, so WebKit starts the page before the first use.
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        if let url = Bundle.main.url(forResource: "capture", withExtension: "html") {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self, !self.isOpen else { return }
            self.window.orderOut(nil)
        }
    }

    private func place() {
        guard let screen else { return }
        window.setFrame(NSRect(x: (screen.frame.midX - width / 2).rounded(), y: screen.frame.maxY - height,
                               width: width, height: height), display: false)
    }

    func setHeight(_ next: CGFloat) {
        let clamped = min(max(next, 80), 400)
        guard clamped != height else { return }
        height = clamped
        place()
    }

    func toggle(on screen: NSScreen) {
        if isOpen { close(); return }
        self.screen = screen
        isOpen = true
        place()
        window.alphaValue = 1
        window.ignoresMouseEvents = false
        window.orderFrontRegardless()
        window.makeKey()
        if let web { window.makeFirstResponder(web) }
        web?.evaluateJavaScript("window.__open && window.__open()", completionHandler: nil)
        watchOutsideClicks()
    }

    /// The page finished loading. Opened before that (a shortcut right after
    /// launch), the card never got its open call and would stay invisible.
    func pageReady() {
        if isOpen { web?.evaluateJavaScript("window.__open && window.__open()", completionHandler: nil) }
    }

    func close() {
        guard isOpen else { return }
        isOpen = false
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        web?.evaluateJavaScript("window.__close && window.__close()", completionHandler: nil)
        // The page folds the card back into the notch first.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) { [weak self] in
            guard let self, !self.isOpen else { return }
            self.window.alphaValue = 0
            self.window.ignoresMouseEvents = true
            self.window.orderOut(nil)
        }
    }

    private func watchOutsideClicks() {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown]
        if let monitor = NSEvent.addGlobalMonitorForEvents(matching: clicks, handler: { [weak self] _ in
            self?.close()
        }) { monitors.append(monitor) }
        if let monitor = NSEvent.addLocalMonitorForEvents(matching: clicks, handler: { [weak self] event in
            if let self, event.window !== self.window { self.close() }
            return event
        }) { monitors.append(monitor) }
    }
}

/// Top-left origin, so the notch page stays put while the window's height changes.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

/// A WKWebView that reacts to the very first click, so buttons work without a
/// preceding focusing click.
/// All of Fire Ring's pages: they talk to the bridge, so each one is handed the
/// bridge's token as it changes (see BridgeToken).
final class AcceptsFirstMouseWebView: WKWebView {
    override init(frame: NSRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        BridgeToken.watch(self)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// 拼音等输入法按这里报的层级摆候选框。不报的话候选框停在菜单栏那一层，
    /// 而 Fire Ring 的面板、刘海、记事卡片都在它上面，打字时看不见自己在选什么字。
    @objc func windowLevel() -> Int { window?.level.rawValue ?? NSWindow.Level.normal.rawValue }
}

/// Global shortcuts recorded by the user in Settings (no Accessibility
/// permission needed), each with a switch to turn it off without forgetting it:
/// one opens Settings, one opens the quick note under the notch. None is set by
/// default: a global shortcut takes the same keys away from every other app.
final class GlobalHotKey {
    struct Combo: Codable, Equatable {
        let keyCode: UInt32
        let mods: UInt32     // Carbon modifier mask
        let label: String

        static func == (a: Combo, b: Combo) -> Bool { a.keyCode == b.keyCode && a.mods == b.mods }
    }

    enum Slot: String, CaseIterable {
        case prefs, capture

        var comboKey: String { self == .prefs ? "hotKey.prefs" : "hotKey.capture" }
        var enabledKey: String { self == .prefs ? "hotKey.enabled" : "hotKey.capture.enabled" }
        var id: UInt32 { self == .prefs ? 2 : 3 }
        var name: String { self == .prefs ? "打开设置" : "记一件事" }
    }

    static let changed = Notification.Name("FireRing.globalHotKeysChanged")

    static func combo(_ slot: Slot) -> Combo? {
        guard let data = UserDefaults.standard.data(forKey: slot.comboKey) else { return nil }
        return try? JSONDecoder().decode(Combo.self, from: data)
    }

    static func isEnabled(_ slot: Slot) -> Bool { UserDefaults.standard.bool(forKey: slot.enabledKey) }

    /// Re-registers and returns why this slot's shortcut could not be used, if it could not.
    private static func apply(_ slot: Slot) -> String? {
        var errors: [Slot: String] = [:]
        NotificationCenter.default.post(name: changed, object: nil, userInfo: ["reply": { (e: [Slot: String]) in errors = e }])
        return errors[slot]
    }

    /// Saves (or clears, with nil) the shortcut. A new one is switched on.
    static func set(_ slot: Slot, _ combo: Combo?) -> String? {
        if let combo, let other = Slot.allCases.first(where: { $0 != slot && Self.combo($0) == combo }) {
            _ = apply(slot)   // the recording paused every shortcut; bring them back
            return combo.label + " 已经用在「" + other.name + "」了"
        }
        if let combo, let data = try? JSONEncoder().encode(combo) {
            UserDefaults.standard.set(data, forKey: slot.comboKey)
            UserDefaults.standard.set(true, forKey: slot.enabledKey)
        } else {
            UserDefaults.standard.removeObject(forKey: slot.comboKey)
            UserDefaults.standard.set(false, forKey: slot.enabledKey)
        }
        return apply(slot)
    }

    static func setEnabled(_ slot: Slot, _ on: Bool) -> String? {
        UserDefaults.standard.set(on && combo(slot) != nil, forKey: slot.enabledKey)
        return apply(slot)
    }

    /// What Settings shows.
    static func state() -> [String: Any] {
        [
            "prefs": combo(.prefs)?.label ?? NSNull(), "enabled": isEnabled(.prefs) && combo(.prefs) != nil,
            "capture": combo(.capture)?.label ?? NSNull(), "captureEnabled": isEnabled(.capture) && combo(.capture) != nil,
        ]
    }

    /// Earlier builds: one on/off switch, then a shortcut for the panel too.
    /// The panel shortcut is gone; a Settings shortcut someone had stays on.
    static func migrate() {
        let defaults = UserDefaults.standard
        let old = "globalHotKeys"
        if defaults.object(forKey: old) != nil {
            if defaults.bool(forKey: old), combo(.prefs) == nil {
                let c = Combo(keyCode: UInt32(kVK_ANSI_F), mods: UInt32(shiftKey | optionKey | cmdKey), label: "⇧⌥⌘F")
                if let data = try? JSONEncoder().encode(c) { defaults.set(data, forKey: Slot.prefs.comboKey) }
            }
            defaults.removeObject(forKey: old)
        }
        defaults.removeObject(forKey: "hotKey.panel")
        for slot in Slot.allCases where defaults.object(forKey: slot.enabledKey) == nil {
            defaults.set(combo(slot) != nil, forKey: slot.enabledKey)
        }
    }

    // MARK: Recording

    private static var monitor: Any?

    /// Waits for the next key press in Fire Ring's own windows. Esc cancels.
    /// Shortcuts are paused meanwhile, so pressing the current one records it.
    static func record(_ slot: Slot, done: @escaping (_ error: String?) -> Void) {
        stopRecording()
        NotificationCenter.default.post(name: changed, object: nil, userInfo: ["pause": true])
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == UInt16(kVK_Escape) {
                stopRecording()
                done(nil)
                return nil
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            guard !flags.intersection([.command, .option, .control]).isEmpty else {
                NSSound.beep()
                return nil   // keep waiting: a shortcut needs ⌘, ⌥ or ⌃
            }
            var mods: UInt32 = 0
            var label = ""
            if flags.contains(.control) { mods |= UInt32(controlKey); label += "⌃" }
            if flags.contains(.option) { mods |= UInt32(optionKey); label += "⌥" }
            if flags.contains(.shift) { mods |= UInt32(shiftKey); label += "⇧" }
            if flags.contains(.command) { mods |= UInt32(cmdKey); label += "⌘" }
            label += keyName(event)
            stopRecording(resume: false)
            done(set(slot, Combo(keyCode: UInt32(event.keyCode), mods: mods, label: label)))
            return nil
        }
    }

    static func stopRecording(resume: Bool = true) {
        if let monitor { NSEvent.removeMonitor(monitor) }
        let was = monitor != nil
        monitor = nil
        if was && resume { NotificationCenter.default.post(name: changed, object: nil) }
    }

    private static let named: [Int: String] = [
        kVK_Space: "空格", kVK_Return: "↩", kVK_Tab: "⇥", kVK_Delete: "⌫", kVK_ForwardDelete: "⌦",
        kVK_LeftArrow: "←", kVK_RightArrow: "→", kVK_UpArrow: "↑", kVK_DownArrow: "↓",
        kVK_Home: "↖", kVK_End: "↘", kVK_PageUp: "⇞", kVK_PageDown: "⇟",
        kVK_F1: "F1", kVK_F2: "F2", kVK_F3: "F3", kVK_F4: "F4", kVK_F5: "F5", kVK_F6: "F6",
        kVK_F7: "F7", kVK_F8: "F8", kVK_F9: "F9", kVK_F10: "F10", kVK_F11: "F11", kVK_F12: "F12",
    ]

    private static func keyName(_ event: NSEvent) -> String {
        if let name = named[Int(event.keyCode)] { return name }
        let base = event.characters(byApplyingModifiers: []) ?? event.charactersIgnoringModifiers ?? "?"
        return base.uppercased()
    }

    // MARK: Registration

    private static let signature: OSType = 0x46524E47 // 'FRNG'
    private var refs: [Slot: EventHotKeyRef] = [:]
    private var handlerRef: EventHandlerRef?
    private let actions: [Slot: () -> Void]
    private var observer: NSObjectProtocol?

    init(actions: [Slot: () -> Void]) {
        self.actions = actions
        Self.migrate()
        installHandler()
        _ = register()
        observer = NotificationCenter.default.addObserver(forName: Self.changed, object: nil, queue: nil) { [weak self] note in
            guard let self else { return }
            self.unregisterKeys()
            if note.userInfo?["pause"] as? Bool == true { return }
            let errors = self.register()
            (note.userInfo?["reply"] as? ([Slot: String]) -> Void)?(errors)
        }
    }

    private func installHandler() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let callback: EventHandlerUPP = { _, event, userData in
            guard let event, let userData else { return noErr }
            var hkID = EventHotKeyID()
            let status = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                           nil, MemoryLayout<EventHotKeyID>.size, nil, &hkID)
            guard status == noErr, hkID.signature == GlobalHotKey.signature,
                  let slot = Slot.allCases.first(where: { $0.id == hkID.id }) else { return noErr }
            let target = Unmanaged<GlobalHotKey>.fromOpaque(userData).takeUnretainedValue()
            DispatchQueue.main.async { target.actions[slot]?() }
            return noErr
        }
        InstallEventHandler(GetApplicationEventTarget(), callback, 1, &eventType, selfPtr, &handlerRef)
    }

    /// Registers each shortcut that is set and switched on; returns why any could not be.
    private func register() -> [Slot: String] {
        var errors: [Slot: String] = [:]
        for slot in Slot.allCases {
            guard Self.isEnabled(slot), let c = Self.combo(slot) else { continue }
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(c.keyCode, c.mods, EventHotKeyID(signature: Self.signature, id: slot.id),
                                             GetApplicationEventTarget(), 0, &ref)
            if status == noErr, let ref { refs[slot] = ref } else { errors[slot] = c.label + " 已被别的软件占用" }
        }
        return errors
    }

    private func unregisterKeys() {
        for ref in refs.values { UnregisterEventHotKey(ref) }
        refs = [:]
    }

    func unregister() {
        unregisterKeys()
        if let h = handlerRef { RemoveEventHandler(h); handlerRef = nil }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        unregister()
    }
}

let island = Island()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.delegate = island
app.run()

/// The bridge's token, in the data folder that only this account can read. The
/// bridge writes a new one each time it starts and holds the port, so it is read
/// fresh for every request and handed on to the pages whenever it changes.
///
/// It is empty until the bridge this app started holds the port, and again once
/// that bridge ends: another account's program may be listening there, so neither
/// the app nor its pages send anything without it.
enum BridgeToken {
    private static let pages = NSHashTable<WKWebView>.weakObjects()
    private static var handedOut = ""
    private static var handedOutAt = Date.distantPast
    /// What the file held before this app's bridge started: a token of an earlier run.
    private static var earlier: String?

    private static func onDisk() -> String {
        let file = FireRingPaths.data.appendingPathComponent("token")
        return ((try? String(contentsOf: file, encoding: .utf8)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func current() -> String {
        guard let earlier else { return "" }
        let token = onDisk()
        return token == earlier ? "" : token
    }

    static func bridgeStarting() {
        earlier = onDisk()
    }

    static func bridgeStopped() {
        earlier = nil
        handOut()
    }

    static func watch(_ page: WKWebView) {
        pages.add(page)
    }

    /// Called once a second. A page that reloaded starts with the token it was
    /// created with, so the current one also goes out every ten seconds.
    static func handOut() {
        let token = current()
        guard token != handedOut || Date().timeIntervalSince(handedOutAt) > 10 else { return }
        handedOut = token
        handedOutAt = Date()
        let script = "window.__BRIDGE_TOKEN__ = \"\(token)\";"
        for page in pages.allObjects { page.evaluateJavaScript(script, completionHandler: nil) }
    }
}
