import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    /// The native Liquid Glass bars over the page (GlassChrome.swift).
    @StateObject private var chrome = ChromeModel()

    var body: some Scene {
        WindowGroup {
            ZStack {
                CapacitorView(chrome: chrome)
                    .ignoresSafeArea()
                GlassChrome(model: chrome)
            }
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
