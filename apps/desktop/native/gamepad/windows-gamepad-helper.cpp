#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <xinput.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Gaming.Input.h>
#include <algorithm>
#include <atomic>
#include <array>
#include <chrono>
#include <iostream>
#include <string>
#include <thread>

#include "gamepad_protocol.h"

using winrt::Windows::Gaming::Input::Gamepad;
using winrt::Windows::Gaming::Input::GamepadButtons;
using winrt::Windows::Gaming::Input::GamepadReading;
using winrt::Windows::Gaming::Input::RawGameController;

struct GamepadDevice {
  Gamepad pad{ nullptr };
  std::string source;
  std::string name;
  const char *transport = "unknown";
};

struct XInputSource {
  HMODULE module = LoadLibraryExW(L"xinput1_4.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  decltype(&XInputGetState) read = nullptr;
  decltype(&XInputGetCapabilities) capabilities = nullptr;

  XInputSource() {
    if (!module) module = LoadLibraryExW(L"xinput9_1_0.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (module) {
      read = reinterpret_cast<decltype(read)>(GetProcAddress(module, "XInputGetState"));
      capabilities = reinterpret_cast<decltype(capabilities)>(GetProcAddress(module, "XInputGetCapabilities"));
    }
  }
  ~XInputSource() { if (module) FreeLibrary(module); }
};

static gp_family controller_family(uint16_t vendor) {
  switch (vendor) {
    case 0x045e: return GP_XBOX;
    case 0x054c: return GP_PLAYSTATION;
    case 0x057e: return GP_NINTENDO;
    default: return GP_GENERIC;
  }
}

static gp_frame read_gamepad(const GamepadReading &reading) {
  gp_frame frame{};
  const std::array<GamepadButtons, GP_BUTTONS> mapping = {
    GamepadButtons::A, GamepadButtons::B, GamepadButtons::X, GamepadButtons::Y,
    GamepadButtons::LeftShoulder, GamepadButtons::RightShoulder, GamepadButtons::None, GamepadButtons::None,
    GamepadButtons::View, GamepadButtons::Menu, GamepadButtons::None,
    GamepadButtons::LeftThumbstick, GamepadButtons::RightThumbstick,
    GamepadButtons::DPadUp, GamepadButtons::DPadDown, GamepadButtons::DPadLeft, GamepadButtons::DPadRight
  };
  for (size_t index = 0; index < mapping.size(); index++) {
    frame.buttons[index] = (static_cast<uint32_t>(reading.Buttons) & static_cast<uint32_t>(mapping[index])) != 0;
  }
  frame.axes[GP_LX] = reading.LeftThumbstickX;
  frame.axes[GP_LY] = reading.LeftThumbstickY;
  frame.axes[GP_RX] = reading.RightThumbstickX;
  frame.axes[GP_RY] = reading.RightThumbstickY;
  frame.left_trigger = reading.LeftTrigger;
  frame.right_trigger = reading.RightTrigger;
  frame.buttons[GP_LT] = frame.left_trigger >= 0.5;
  frame.buttons[GP_RT] = frame.right_trigger >= 0.5;
  return frame;
}

static gp_frame read_xinput(const XINPUT_GAMEPAD &reading) {
  gp_frame frame{};
  const std::array<WORD, GP_BUTTONS> mapping = {
    XINPUT_GAMEPAD_A, XINPUT_GAMEPAD_B, XINPUT_GAMEPAD_X, XINPUT_GAMEPAD_Y,
    XINPUT_GAMEPAD_LEFT_SHOULDER, XINPUT_GAMEPAD_RIGHT_SHOULDER, 0, 0,
    XINPUT_GAMEPAD_BACK, XINPUT_GAMEPAD_START, 0,
    XINPUT_GAMEPAD_LEFT_THUMB, XINPUT_GAMEPAD_RIGHT_THUMB,
    XINPUT_GAMEPAD_DPAD_UP, XINPUT_GAMEPAD_DPAD_DOWN, XINPUT_GAMEPAD_DPAD_LEFT, XINPUT_GAMEPAD_DPAD_RIGHT
  };
  for (size_t index = 0; index < mapping.size(); index++) frame.buttons[index] = (reading.wButtons & mapping[index]) != 0;
  frame.axes[GP_LX] = gp_signed_axis(reading.sThumbLX);
  frame.axes[GP_LY] = gp_signed_axis(reading.sThumbLY);
  frame.axes[GP_RX] = gp_signed_axis(reading.sThumbRX);
  frame.axes[GP_RY] = gp_signed_axis(reading.sThumbRY);
  frame.left_trigger = reading.bLeftTrigger / 255.0;
  frame.right_trigger = reading.bRightTrigger / 255.0;
  frame.buttons[GP_LT] = frame.left_trigger >= 0.5;
  frame.buttons[GP_RT] = frame.right_trigger >= 0.5;
  return frame;
}

static std::array<GamepadDevice, GP_FAMILIES> discover_gamepads(bool winrt_ready) {
  std::array<GamepadDevice, GP_FAMILIES> devices;
  if (!winrt_ready) return devices;
  try {
    for (const auto &pad : Gamepad::Gamepads()) {
      try {
        const auto raw = RawGameController::FromGameController(pad);
        const gp_family family = raw ? controller_family(raw.HardwareVendorId()) : GP_GENERIC;
        if (devices[family].pad) continue;
        std::string name = raw ? winrt::to_string(raw.DisplayName()) : "Gamepad";
        if (name.empty() || name.size() > 256) name = "Gamepad";
        std::string source = raw ? winrt::to_string(raw.NonRoamableId()) : name;
        if (source.empty()) source = name;
        devices[family] = { pad, source, name, pad.IsWireless() ? "unknown" : "usb" };
      } catch (const winrt::hresult_error &) { /* The controller retired during enumeration. */ }
    }
  } catch (const winrt::hresult_error &) { /* Keep the native XInput fallback available. */ }
  return devices;
}

static bool same_frame(const gp_frame &left, const gp_frame &right) {
  for (int index = 0; index < GP_BUTTONS; index++) if (left.buttons[index] != right.buttons[index]) return false;
  for (int index = 0; index < GP_AXES; index++) if (left.axes[index] != right.axes[index]) return false;
  return left.left_trigger == right.left_trigger && left.right_trigger == right.right_trigger;
}

int main() {
  bool winrt_ready = false;
  try { winrt::init_apartment(winrt::apartment_type::multi_threaded); winrt_ready = true; }
  catch (const winrt::hresult_error &) { /* Older or restricted sessions can still use XInput. */ }

  static std::atomic<bool> running{ true };
  static std::atomic<bool> probe{ true };
  std::thread([] {
    std::string command;
    while (std::getline(std::cin, command)) {
      if (command == "stop") break;
      if (command == "probe") probe = true;
    }
    running = false;
  }).detach();

  gp_log("Windows gamepad helper ready");
  XInputSource xinput;
  std::array<GamepadDevice, GP_FAMILIES> devices;
  std::array<std::string, GP_FAMILIES> previous_sources;
  std::array<gp_frame, GP_FAMILIES> previous{};
  auto next_scan = std::chrono::steady_clock::now();
  while (running) {
    const auto now = std::chrono::steady_clock::now();
    const bool report = probe.exchange(false);
    if (report || now >= next_scan) {
      devices = discover_gamepads(winrt_ready);
      next_scan = now + std::chrono::milliseconds(750);
      if (report) gp_log("Windows gamepad probe complete");
    }
    const bool winrt_has_device = std::any_of(devices.begin(), devices.end(), [](const auto &device) { return static_cast<bool>(device.pad); });
    for (int index = 0; index < GP_FAMILIES; index++) {
      const auto family = static_cast<gp_family>(index);
      auto source = devices[index].source;
      auto name = devices[index].name;
      const char *transport = devices[index].transport;
      gp_frame frame{};
      if (devices[index].pad) {
        try { frame = read_gamepad(devices[index].pad.GetCurrentReading()); }
        catch (const winrt::hresult_error &) { devices[index] = {}; source.clear(); }
      }
      if (source.empty() && family == GP_XBOX && !winrt_has_device && xinput.read) {
        for (DWORD slot = 0; slot < XUSER_MAX_COUNT; slot++) {
          XINPUT_STATE state{};
          if (xinput.read(slot, &state) == ERROR_SUCCESS) {
            source = "xinput:" + std::to_string(slot);
            name = "Xbox controller";
            XINPUT_CAPABILITIES capabilities{};
            if (xinput.capabilities && xinput.capabilities(slot, XINPUT_FLAG_GAMEPAD, &capabilities) == ERROR_SUCCESS) {
              transport = (capabilities.Flags & XINPUT_CAPS_WIRELESS) ? "unknown" : "usb";
            }
            frame = read_xinput(state.Gamepad);
            break;
          }
        }
      }
      const bool changed = previous_sources[index] != source;
      if (changed && !previous_sources[index].empty()) gp_presence(family, nullptr, nullptr, -1, nullptr);
      if (!source.empty()) {
        if (changed || report) gp_presence(family, name.c_str(), transport, -1, "unknown");
        if (changed || report || !same_frame(previous[index], frame)) gp_emit_frame(family, &frame);
      }
      previous_sources[index] = std::move(source);
      previous[index] = frame;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(16));
  }
  for (auto &device : devices) device = {};
  if (winrt_ready) winrt::uninit_apartment();
  return 0;
}
