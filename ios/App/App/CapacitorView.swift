import SwiftUI
import Capacitor

struct CapacitorView: UIViewControllerRepresentable {
    let chrome: ChromeModel

    func makeUIViewController(context: Context) -> CAPBridgeViewController {
        let vc = TCalBridgeViewController()
        vc.chrome = chrome
        return vc
    }

    func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
