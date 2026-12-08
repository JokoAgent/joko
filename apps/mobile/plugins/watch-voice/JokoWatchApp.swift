#if os(watchOS)
import SwiftUI

@main
struct JokoWatchApp: App {
  @StateObject private var controller = WatchVoiceController()
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      WatchVoiceRootView(controller: controller)
        .onChange(of: scenePhase) { _, nextPhase in
          controller.updateWristState(
            sceneActive: nextPhase == .active,
            luminanceReduced: false
          )
        }
    }
  }
}

struct WatchVoiceRootView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var showPartners = false

  var body: some View {
    NavigationStack {
      VStack(spacing: 8) {
        headerView
        statusOrbView
        if !isLuminanceReduced && !controller.snapshot.lowPowerUi {
          captionPreview
        }
        controlsView
      }
      .padding(.horizontal, 8)
      .toolbar {
        if !controller.partners.isEmpty && !isLuminanceReduced {
          ToolbarItem(placement: .topBarTrailing) {
            Button {
              showPartners = true
            } label: {
              Image(systemName: "person.2")
            }
          }
        }
      }
      .sheet(isPresented: $showPartners) {
        List(controller.partners) { partner in
          Button {
            controller.selectPartner(partner.id)
            showPartners = false
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(partner.name)
                .font(.headline)
              if let host = partner.hostName {
                Text(partner.hostOnline ? host : "\(host) · Offline")
                  .font(.caption2)
                  .foregroundStyle(.secondary)
              }
            }
          }
        }
      }
    }
    .onChange(of: isLuminanceReduced) { _, dimmed in
      controller.updateWristState(sceneActive: !dimmed, luminanceReduced: dimmed)
    }
  }

  private var headerView: some View {
    VStack(spacing: 1) {
      Text(controller.activePartnerName)
        .font(.headline)
        .lineLimit(1)
      Text(statusText)
        .font(.caption2)
        .foregroundStyle(statusColor)
        .lineLimit(1)
    }
  }

  private var statusOrbView: some View {
    let scale = isLuminanceReduced ? 1.0 : (1.0 + min(0.22, controller.level * 0.25))
    return Circle()
      .fill(statusColor.opacity(isLuminanceReduced ? 0.3 : 0.85))
      .frame(width: 44, height: 44)
      .scaleEffect(scale)
      .overlay {
        Image(systemName: orbSymbol)
          .font(.system(size: 18, weight: .semibold))
          .foregroundStyle(.white)
      }
      .animation(isLuminanceReduced ? nil : .easeOut(duration: 0.12), value: controller.level)
      .onTapGesture {
        if controller.snapshot.phase == .speaking || controller.snapshot.phase == .preparing {
          controller.interrupt()
        }
      }
  }

  @ViewBuilder
  private var captionPreview: some View {
    let text = !controller.liveDraft.isEmpty
      ? controller.liveDraft
      : (controller.captions.first?.text ?? "")
    if !text.isEmpty {
      Text(text)
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(2)
        .multilineTextAlignment(.center)
    }
  }

  @ViewBuilder
  private var controlsView: some View {
    if controller.snapshot.phase.isLive {
      HStack(spacing: 10) {
        Button {
          controller.toggleMute()
        } label: {
          Image(systemName: controller.snapshot.muted ? "mic.slash.fill" : "mic.fill")
        }
        .buttonStyle(.bordered)
        .tint(controller.snapshot.muted ? .orange : .gray)

        if controller.snapshot.phase == .speaking || controller.snapshot.phase == .preparing {
          Button {
            controller.interrupt()
          } label: {
            Image(systemName: "hand.raised.fill")
          }
          .buttonStyle(.bordered)
          .tint(.orange)
        }

        Button(role: .destructive) {
          controller.endCall()
        } label: {
          Image(systemName: "phone.down.fill")
        }
        .buttonStyle(.borderedProminent)
        .tint(.red)
      }
    } else {
      Button {
        controller.startCall(audioMode: .watchAudio)
      } label: {
        Label(
          controller.snapshot.phase == .paused ? "Resume" : "Talk",
          systemImage: "waveform"
        )
      }
      .buttonStyle(.borderedProminent)
      .tint(.orange)
      .disabled(controller.snapshot.phoneProximity != .nearbyReachable)
    }
  }

  private var statusText: String {
    switch controller.snapshot.phase {
    case .idle:
      return controller.snapshot.phoneProximity == .nearbyReachable ? "Ready" : "iPhone unreachable"
    case .connecting: return "Connecting…"
    case .listening: return controller.snapshot.muted ? "Muted" : "Listening"
    case .preparing: return "Thinking…"
    case .speaking: return "Speaking"
    case .paused: return "Paused"
    case .reconnecting: return "Reconnecting…"
    case .ended: return "Ended"
    case .error: return controller.snapshot.errorMessage ?? "Error"
    }
  }

  private var statusColor: Color {
    switch controller.snapshot.phase {
    case .speaking: return .orange
    case .listening: return controller.snapshot.muted ? .gray : .green
    case .connecting, .preparing, .reconnecting: return .orange
    case .error: return .red
    default: return .secondary
    }
  }

  private var orbSymbol: String {
    switch controller.snapshot.phase {
    case .speaking: return "waveform"
    case .listening: return controller.snapshot.muted ? "mic.slash.fill" : "mic.fill"
    case .connecting, .reconnecting: return "antenna.radiowaves.left.and.right"
    case .error: return "exclamationmark.triangle.fill"
    default: return "bolt.fill"
    }
  }
}
#endif
