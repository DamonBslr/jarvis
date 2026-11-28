import AVFoundation
import SwiftUI

struct PairingView: View {
    @Environment(AppModel.self) private var model
    @State private var scanning = false
    @State private var pasting = false
    @State private var link = ""

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 18) {
                Image("Orb")
                    .resizable()
                    .frame(width: 96, height: 96)
                    .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .accessibilityHidden(true)
                Text("Jarvis Remote")
                    .font(.largeTitle.weight(.semibold))
                    .foregroundStyle(Theme.text)
                Text("Continue your chats with Jarvis from anywhere. Agents keep running on your Mac; you follow along, answer and send new work from here.")
                    .font(.callout)
                    .foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
            }
            Spacer()
            VStack(alignment: .leading, spacing: 12) {
                step(1, "On your Mac, open Jarvis → Settings → Phone.")
                step(2, "Click Pair iPhone.")
                step(3, "Scan the code shown there.")
            }
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.line))
            .padding(.horizontal, 20)

            if let err = model.pairingError {
                Text(err)
                    .font(.footnote)
                    .foregroundStyle(Theme.err)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .padding(.top, 12)
            }

            VStack(spacing: 10) {
                Button {
                    scanning = true
                } label: {
                    Label("Scan pairing code", systemImage: "qrcode.viewfinder")
                        .font(.body.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.accentFill)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                Button("Paste pairing link") { pasting = true }
                    .font(.callout)
                    .padding(.vertical, 8)
            }
            .padding(.horizontal, 20)
            .padding(.top, 20)
            .padding(.bottom, 12)
        }
        .sheet(isPresented: $scanning) {
            ScannerSheet { code in
                scanning = false
                model.pair(link: code)
            }
        }
        .alert("Pairing link", isPresented: $pasting) {
            TextField("jarvis://pair?…", text: $link)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Pair") { model.pair(link: link) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("In Settings → Phone on your Mac, click “Copy pairing link”.")
        }
        .onAppear {
            if let s = UIPasteboard.general.string, s.hasPrefix("jarvis://pair") { link = s }
        }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(n)")
                .font(.footnote.weight(.semibold).monospacedDigit())
                .foregroundStyle(Theme.accent)
                .frame(width: 22, height: 22)
                .background(Theme.accentSoft, in: Circle())
            Text(text)
                .font(.callout)
                .foregroundStyle(Theme.text2)
        }
    }
}

struct ScannerSheet: View {
    var onCode: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var denied = false

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if denied {
                    ContentUnavailableView("Camera is off for Jarvis", systemImage: "camera.fill", description: Text("Allow the camera in Settings, or scan the code with the Camera app instead."))
                } else {
                    QRScanner(onCode: onCode).ignoresSafeArea()
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(Theme.accent, lineWidth: 3)
                        .frame(width: 250, height: 250)
                        .accessibilityHidden(true)
                }
            }
            .navigationTitle("Scan pairing code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .task {
                if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
                    denied = !(await AVCaptureDevice.requestAccess(for: .video))
                } else {
                    denied = AVCaptureDevice.authorizationStatus(for: .video) != .authorized
                }
            }
        }
    }
}

/// Camera preview that reports the first QR code it sees.
struct QRScanner: UIViewControllerRepresentable {
    var onCode: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerController {
        let c = ScannerController()
        c.onCode = onCode
        return c
    }

    func updateUIViewController(_ c: ScannerController, context: Context) {}

    final class ScannerController: UIViewController, @preconcurrency AVCaptureMetadataOutputObjectsDelegate {
        var onCode: ((String) -> Void)?
        private let session = AVCaptureSession()
        private var preview: AVCaptureVideoPreviewLayer?
        private var done = false

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            guard let cam = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: cam), session.canAddInput(input) else { return }
            session.addInput(input)
            let out = AVCaptureMetadataOutput()
            guard session.canAddOutput(out) else { return }
            session.addOutput(out)
            out.setMetadataObjectsDelegate(self, queue: .main)
            out.metadataObjectTypes = [.qr]
            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            view.layer.addSublayer(layer)
            preview = layer
            // startRunning blocks; AVCaptureSession is thread-safe for start/stop.
            nonisolated(unsafe) let s = session
            DispatchQueue.global(qos: .userInitiated).async { s.startRunning() }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            preview?.frame = view.bounds
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            nonisolated(unsafe) let s = session
            DispatchQueue.global(qos: .userInitiated).async { s.stopRunning() }
        }

        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
            guard !done, let code = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue, code.hasPrefix("jarvis://") else { return }
            done = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onCode?(code)
        }
    }
}
