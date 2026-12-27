#pragma once
#include <chrono>
#include <set>

// Only status crosses the process boundary. Never retain text or pointer paths.
struct PrivacyGate {
  enum Phase {
    Off,
    Active,
    Pending,
    Confirming,
    Resume,
    Disconnect
  } phase = Off;
  std::set<unsigned> held;
  using Clock = std::chrono::steady_clock;
  Clock::time_point lastInput = Clock::now();
  bool away = false;
  void observe(bool physical, Clock::time_point now = Clock::now()) {
    if (physical) lastInput = now;
  }
  auto idleMs(Clock::time_point now = Clock::now()) const {
    return std::chrono::duration_cast<std::chrono::milliseconds>(now - lastInput).count();
  }
  // An unattended cover has no remote controller that can dismiss a dialog.
  // Only a compositor-confirmed session lock can take its place.
  bool canStop(bool locked) const { return !away || locked; }
  bool needsLock(bool heartbeatExpired) {
    if (!away) return false;
    if (heartbeatExpired) phase = Pending;
    return phase == Pending;
  }
  bool consume(bool physical, unsigned key, bool down, bool trigger) {
    observe(physical);
    if (phase == Off)
      return false;
    if (away) {
      // The authorized virtual seat remains usable until physical interaction.
      if (!physical) return phase != Active;
      if (trigger) phase = Pending;
      return true;
    }
    // Main drains its old helper before presenting confirmation. Let that
    // helper release already-held input, but reject any new press immediately.
    if (!physical)
      return phase != Active && !(phase == Pending && !down && !trigger);
    if (held.contains(key)) {
      if (!down)
        held.erase(key);
      return true;
    }
    // Release a key/button pressed before privacy started. Dropping that edge
    // would leave the underlying application with a permanently held input.
    if (phase == Active && !down && !trigger)
      return false;
    if (phase == Active && trigger)
      phase = Pending;
    if (down)
      held.insert(key);
    return true;
  }
  void stop() {
    away = false;
    phase = Off;
    held.clear();
  }
};
