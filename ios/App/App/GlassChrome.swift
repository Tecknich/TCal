import SwiftUI
import Capacitor
import WebKit

// The app's native Liquid Glass bars, drawn over the web page: a floating tab
// bar with a create button at the bottom, and the calendar's buttons at the
// top. The page (web/src/chrome.ts) tells them what to show through the
// "tcalChrome" message handler; taps go back as "tcal-chrome" window events.

/// What the page asked the bars to show.
final class ChromeModel: ObservableObject {
    @Published var visible = false
    @Published var tab = "calendar"
    @Published var view = "listWeek"
    /// "system", "light" or "dark" (Settings > Appearance).
    /// Kept natively too, so the app opens in the right look before the page loads.
    @Published var appearance = UserDefaults.standard.string(forKey: "tcal.appearance") ?? "system" {
        didSet {
            guard appearance != oldValue else { return }
            UserDefaults.standard.set(appearance, forKey: "tcal.appearance")
            applyAppearance()
        }
    }
    weak var webView: WKWebView?

    /// Light or dark for the whole app, the page included (its prefers-color-scheme
    /// follows the window). Set on the windows directly: SwiftUI's
    /// preferredColorScheme doesn't reliably go back to following the phone.
    var interfaceStyle: UIUserInterfaceStyle {
        appearance == "light" ? .light : appearance == "dark" ? .dark : .unspecified
    }

    func applyAppearance() {
        let style = interfaceStyle
        for scene in UIApplication.shared.connectedScenes {
            (scene as? UIWindowScene)?.windows.forEach { $0.overrideUserInterfaceStyle = style }
        }
    }

    func update(_ body: [String: Any]) {
        withAnimation(.spring(response: 0.35, dampingFraction: 0.85)) {
            if let v = body["visible"] as? Bool { visible = v }
            if let t = body["tab"] as? String { tab = t }
            if let v = body["view"] as? String { view = v }
            if let a = body["appearance"] as? String { appearance = a }
        }
    }

    /// Sends a tap to the page.
    func send(_ action: [String: String]) {
        guard let data = try? JSONSerialization.data(withJSONObject: action),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tcal-chrome',{detail:\(json)}))")
    }
}

/// Passes the page's messages to the model, without the web view keeping it alive.
final class ChromeMessages: NSObject, WKScriptMessageHandler {
    weak var model: ChromeModel?
    init(model: ChromeModel) { self.model = model }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        DispatchQueue.main.async { self.model?.update(body) }
    }
}

/// Capacitor's view controller, with the page connected to the bars.
final class TCalBridgeViewController: CAPBridgeViewController {
    var chrome: ChromeModel?

    override func viewDidLoad() {
        // Before the page's first paint, so a saved Dark doesn't flash white.
        if let chrome { overrideUserInterfaceStyle = chrome.interfaceStyle }
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        webView?.isOpaque = false
        webView?.backgroundColor = .systemBackground
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        overrideUserInterfaceStyle = .unspecified
        chrome?.applyAppearance()
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        // Here, not in webViewConfiguration(for:): Capacitor swaps in its own
        // content controller after that, which would drop the handler.
        if let chrome {
            webView?.configuration.userContentController.add(ChromeMessages(model: chrome), name: "tcalChrome")
        }
        chrome?.webView = webView
        // The page scrolls itself; the outer scroll view shouldn't bounce or shift for the bars.
        webView?.scrollView.bounces = false
        webView?.scrollView.isScrollEnabled = false
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
    }
}

// MARK: - The bars

private struct TabItem: Identifiable {
    let id: String
    let label: String
    let icon: String
}

private let tabs = [
    TabItem(id: "calendar", label: "Calendar", icon: "calendar"),
    TabItem(id: "birthdays", label: "Birthdays", icon: "gift"),
    TabItem(id: "settings", label: "Settings", icon: "gearshape"),
]

private let views: [(id: String, label: String, icon: String)] = [
    ("dayGridMonth", "Month", "calendar"),
    ("timeGridWeek", "Week", "rectangle.split.3x1"),
    ("timeGridDay", "Day", "rectangle"),
    ("listWeek", "Agenda", "list.bullet"),
]

struct GlassChrome: View {
    @ObservedObject var model: ChromeModel
    @Namespace private var selection
    /// The bars step aside while the keyboard is up.
    @State private var keyboard = false

    var body: some View {
        // The bars stay in place and only fade, so a tap right after a sheet
        // closes or a tab changes lands on them rather than on the page below.
        let shown = model.visible && !keyboard
        VStack(spacing: 0) {
            topBar
                .opacity(shown && model.tab == "calendar" ? 1 : 0)
                .allowsHitTesting(shown && model.tab == "calendar")
            Spacer(minLength: 0)
            bottomBar
                .opacity(shown ? 1 : 0)
                .allowsHitTesting(shown)
        }
        .padding(.horizontal, 16)
        .ignoresSafeArea(.keyboard)
        .animation(.easeOut(duration: 0.15), value: shown)
        .animation(.easeOut(duration: 0.15), value: model.tab)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
    }

    // Today on the left; view, search and calendars on the right.
    private var topBar: some View {
        HStack {
            Button {
                model.send(["action": "today"])
            } label: {
                Text("Today")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 18)
                    .frame(height: 44)
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .glass(Capsule())

            Spacer()

            HStack(spacing: 0) {
                Menu {
                    Picker("View", selection: Binding(
                        get: { model.view },
                        set: { v in
                            model.view = v
                            model.send(["action": "view", "view": v])
                        }
                    )) {
                        ForEach(views, id: \.id) { v in
                            Label(v.label, systemImage: v.icon).tag(v.id)
                        }
                    }
                } label: {
                    barIcon(views.first { $0.id == model.view }?.icon ?? "calendar")
                }
                .accessibilityLabel("View")
                Button { model.send(["action": "search"]) } label: { barIcon("magnifyingglass") }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Search events")
                Button { model.send(["action": "calendars"]) } label: { barIcon("list.bullet.circle") }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Calendars")
            }
            .padding(.horizontal, 4)
            .glass(Capsule())
        }
        .padding(.top, 4)
    }

    private func barIcon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(.primary)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }

    // The floating tab bar, and + beside it (new event, or new birthday).
    private var bottomBar: some View {
        GlassGroup {
            HStack(spacing: 12) {
                HStack(spacing: 0) {
                    ForEach(tabs) { t in tabButton(t) }
                }
                .padding(4)
                .glass(Capsule(), interactive: false)

                if model.tab != "settings" {
                    Button {
                        model.send(["action": "create"])
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 62, height: 62)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .glass(Circle(), tint: .accentColor)
                    .accessibilityLabel(model.tab == "birthdays" ? "Add birthday" : "Create event")
                    .transition(.scale.combined(with: .opacity))
                }
            }
        }
        .padding(.bottom, 2)
    }

    private func tabButton(_ t: TabItem) -> some View {
        let on = model.tab == t.id
        return Button {
            guard !on else { return }
            UISelectionFeedbackGenerator().selectionChanged()
            withAnimation(.spring(response: 0.35, dampingFraction: 0.85)) { model.tab = t.id }
            model.send(["action": "tab", "tab": t.id])
        } label: {
            VStack(spacing: 2) {
                Image(systemName: t.icon)
                    .font(.system(size: 20, weight: .medium))
                    .symbolVariant(on ? .fill : .none)
                    .frame(height: 24)
                Text(t.label).font(.system(size: 10, weight: .semibold))
            }
            .foregroundStyle(on ? Color.accentColor : Color.primary)
            .frame(maxWidth: .infinity, minHeight: 54)
            .background {
                if on {
                    Capsule()
                        .fill(Color.primary.opacity(0.08))
                        .matchedGeometryEffect(id: "selected", in: selection)
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(t.label)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

// MARK: - Liquid Glass, with a material fallback before iOS 26

private extension View {
    @ViewBuilder
    func glass<S: Shape>(_ shape: S, tint: Color? = nil, interactive: Bool = true) -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(tint.map { Glass.regular.tint($0).interactive(interactive) } ?? Glass.regular.interactive(interactive), in: shape)
        } else if let tint {
            self.background(tint, in: shape).shadow(color: .black.opacity(0.15), radius: 10, y: 4)
        } else {
            self.background(.regularMaterial, in: shape).shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        }
    }
}

/// Lets neighbouring glass shapes blend into each other on iOS 26.
private struct GlassGroup<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        if #available(iOS 26.0, *) {
            GlassEffectContainer(spacing: 12) { content }
        } else {
            content
        }
    }
}
