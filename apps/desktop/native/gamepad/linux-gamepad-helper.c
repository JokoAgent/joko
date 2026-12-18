#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/joystick.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "gamepad_protocol.h"

#define BITS_PER_WORD (sizeof(unsigned long) * 8)
#define BIT_ARRAY(maximum) (((maximum) + BITS_PER_WORD) / BITS_PER_WORD)

struct controller {
  int fd;
  bool joydev;
  bool changed;
  bool dropped;
  enum gp_family family;
  char name[256];
  const char *transport;
  char identity[512];
  struct input_absinfo calibration[ABS_CNT];
  uint16_t button_map[KEY_MAX - BTN_MISC + 1];
  uint8_t axis_map[ABS_CNT];
  struct gp_frame frame;
};

static bool has_bit(const unsigned long *bits, unsigned int code) {
  return (bits[code / BITS_PER_WORD] & (1UL << (code % BITS_PER_WORD))) != 0;
}

static enum gp_family identify_family(unsigned int vendor, const char *name) {
  if (vendor == 0x045e || strcasestr(name, "xbox") || strcasestr(name, "x-box")) return GP_XBOX;
  if (vendor == 0x054c || strcasestr(name, "dualsense") || strcasestr(name, "dualshock")) return GP_PLAYSTATION;
  if (vendor == 0x057e || strcasestr(name, "nintendo") || strcasestr(name, "joy-con")) return GP_NINTENDO;
  return GP_GENERIC;
}

static const unsigned int button_codes[GP_BUTTONS] = {
  BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH, BTN_TL, BTN_TR, BTN_TL2, BTN_TR2, BTN_SELECT, BTN_START,
  BTN_MODE, BTN_THUMBL, BTN_THUMBR, BTN_DPAD_UP, BTN_DPAD_DOWN, BTN_DPAD_LEFT, BTN_DPAD_RIGHT
};

static void read_button(struct controller *device, unsigned int code, bool value) {
  for (int index = 0; index < GP_BUTTONS; index++) {
    if (button_codes[index] != code) continue;
    device->frame.buttons[index] = value;
    if (index == GP_LT && (device->joydev || device->calibration[ABS_Z].maximum <= device->calibration[ABS_Z].minimum)) {
      device->frame.left_trigger = value ? 1 : 0;
    }
    if (index == GP_RT && (device->joydev || device->calibration[ABS_RZ].maximum <= device->calibration[ABS_RZ].minimum)) {
      device->frame.right_trigger = value ? 1 : 0;
    }
    return;
  }
}

static double axis_value(const struct controller *device, unsigned int code, int value, bool trigger) {
  if (device->joydev) return trigger ? (value + 32768.0) / 65535.0 : gp_signed_axis(value);
  const struct input_absinfo *calibration = &device->calibration[code];
  const double low = calibration->minimum;
  const double high = calibration->maximum;
  if (low >= high) return 0;
  if (trigger) return gp_clamp((value - low) / (high - low), 0, 1);
  const double center = (low + high) / 2;
  const double flat = calibration->flat;
  if (flat > 0 && value >= center - flat && value <= center + flat) return 0;
  return gp_clamp((value - center) / (value < center ? center - low : high - center), -1, 1);
}

static void read_axis(struct controller *device, unsigned int code, int value) {
  struct gp_frame *frame = &device->frame;
  switch (code) {
    case ABS_X: frame->axes[GP_LX] = axis_value(device, code, value, false); break;
    case ABS_Y: frame->axes[GP_LY] = -axis_value(device, code, value, false); break;
    case ABS_RX: frame->axes[GP_RX] = axis_value(device, code, value, false); break;
    case ABS_RY: frame->axes[GP_RY] = -axis_value(device, code, value, false); break;
    case ABS_Z:
    case ABS_BRAKE: frame->left_trigger = axis_value(device, code, value, true); frame->buttons[GP_LT] = frame->left_trigger >= 0.5; break;
    case ABS_RZ:
    case ABS_GAS: frame->right_trigger = axis_value(device, code, value, true); frame->buttons[GP_RT] = frame->right_trigger >= 0.5; break;
    case ABS_HAT0X: frame->buttons[GP_LEFT] = value < 0; frame->buttons[GP_RIGHT] = value > 0; break;
    case ABS_HAT0Y: frame->buttons[GP_UP] = value < 0; frame->buttons[GP_DOWN] = value > 0; break;
  }
}

static void read_current_evdev(struct controller *device) {
  memset(&device->frame, 0, sizeof(device->frame));
  unsigned long key_state[BIT_ARRAY(KEY_MAX)] = {0};
  if (ioctl(device->fd, EVIOCGKEY(sizeof(key_state)), key_state) >= 0) {
    for (int index = 0; index < GP_BUTTONS; index++) read_button(device, button_codes[index], has_bit(key_state, button_codes[index]));
  }
  const unsigned int axes[] = { ABS_X, ABS_Y, ABS_RX, ABS_RY, ABS_Z, ABS_RZ, ABS_BRAKE, ABS_GAS, ABS_HAT0X, ABS_HAT0Y };
  for (size_t index = 0; index < sizeof(axes) / sizeof(*axes); index++) {
    const unsigned int code = axes[index];
    struct input_absinfo info;
    if (ioctl(device->fd, EVIOCGABS(code), &info) == 0) {
      device->calibration[code] = info;
      read_axis(device, code, info.value);
    }
  }
}

static bool configure_evdev(struct controller *device) {
  unsigned long keys[BIT_ARRAY(KEY_MAX)] = {0};
  unsigned long axes[BIT_ARRAY(ABS_MAX)] = {0};
  struct input_id id = {0};
  if (ioctl(device->fd, EVIOCGBIT(EV_KEY, sizeof(keys)), keys) < 0 || !has_bit(keys, BTN_SOUTH) || !has_bit(keys, BTN_EAST)
    || ioctl(device->fd, EVIOCGBIT(EV_ABS, sizeof(axes)), axes) < 0 || !has_bit(axes, ABS_X) || !has_bit(axes, ABS_Y)) return false;
  ioctl(device->fd, EVIOCGID, &id);
  ioctl(device->fd, EVIOCGNAME(sizeof(device->name) - 1), device->name);
  device->family = identify_family(id.vendor, device->name);
  device->transport = id.bustype == BUS_USB ? "usb" : id.bustype == BUS_BLUETOOTH ? "bluetooth" : "unknown";
  read_current_evdev(device);
  return true;
}

static bool configure_joydev(struct controller *device) {
  uint8_t axes = 0;
  uint8_t buttons = 0;
  if (ioctl(device->fd, JSIOCGAXES, &axes) < 0 || axes < 2 || axes > ABS_CNT
    || ioctl(device->fd, JSIOCGBUTTONS, &buttons) < 0 || buttons < 4
    || ioctl(device->fd, JSIOCGAXMAP, device->axis_map) < 0 || ioctl(device->fd, JSIOCGBTNMAP, device->button_map) < 0) return false;
  bool south = false;
  bool east = false;
  for (size_t index = 0; index < buttons; index++) {
    south = south || device->button_map[index] == BTN_SOUTH;
    east = east || device->button_map[index] == BTN_EAST;
  }
  if (!south || !east) return false;
  ioctl(device->fd, JSIOCGNAME(sizeof(device->name) - 1), device->name);
  device->family = identify_family(0, device->name);
  device->transport = "unknown";
  return true;
}

static void scan_kind(struct controller *devices, const char *prefix, bool joydev) {
  DIR *directory = opendir("/dev/input");
  if (!directory) return;
  const size_t prefix_size = strlen(prefix);
  struct dirent *entry;
  while ((entry = readdir(directory)) != NULL) {
    if (strncmp(entry->d_name, prefix, prefix_size) != 0) continue;
    const char *suffix = entry->d_name + prefix_size;
    if (!*suffix || strlen(suffix) > 5 || strspn(suffix, "0123456789") != strlen(suffix)) continue;
    char path[64];
    snprintf(path, sizeof(path), "/dev/input/%s%.5s", prefix, suffix);
    struct controller candidate = { .fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW), .joydev = joydev };
    if (candidate.fd < 0) continue;
    struct stat identity;
    if (fstat(candidate.fd, &identity) < 0 || !S_ISCHR(identity.st_mode)
      || !(joydev ? configure_joydev(&candidate) : configure_evdev(&candidate))) { close(candidate.fd); continue; }
    char sysfs[96];
    snprintf(sysfs, sizeof(sysfs), "/sys/class/input/%s%.5s/device", prefix, suffix);
    char *resolved = realpath(sysfs, NULL);
    snprintf(candidate.identity, sizeof(candidate.identity), "%s", resolved ? resolved : path);
    free(resolved);
    bool duplicate = false;
    for (int index = 0; index < GP_FAMILIES; index++) {
      if (devices[index].fd >= 0 && strcmp(candidate.identity, devices[index].identity) == 0) duplicate = true;
    }
    if (duplicate || devices[candidate.family].fd >= 0) { close(candidate.fd); continue; }
    if (!candidate.name[0]) snprintf(candidate.name, sizeof(candidate.name), "Gamepad");
    for (unsigned char *ch = (unsigned char *)candidate.name; *ch; ch++) if (*ch < 32 || *ch > 126) *ch = '?';
    candidate.changed = true;
    devices[candidate.family] = candidate;
    gp_presence(candidate.family, candidate.name, candidate.transport, -1, "unknown");
  }
  closedir(directory);
}

static bool poll_controller(struct controller *device) {
  for (int count = 0; count < 256; count++) {
    struct input_event event;
    struct js_event js;
    const size_t size = device->joydev ? sizeof(js) : sizeof(event);
    const ssize_t length = read(device->fd, device->joydev ? (void *)&js : (void *)&event, size);
    if (length < 0 && errno == EINTR) continue;
    if (length < 0 && errno == EAGAIN) return true;
    if (length != (ssize_t)size) return false;
    if (device->joydev) {
      const uint8_t type = js.type & (uint8_t)~JS_EVENT_INIT;
      if (type == JS_EVENT_BUTTON) read_button(device, device->button_map[js.number], js.value != 0);
      if (type == JS_EVENT_AXIS && js.number < ABS_CNT) read_axis(device, device->axis_map[js.number], js.value);
    } else {
      if (event.type == EV_SYN && event.code == SYN_DROPPED) { device->dropped = true; device->changed = false; continue; }
      if (device->dropped) {
        if (event.type != EV_SYN || event.code != SYN_REPORT) continue;
        read_current_evdev(device);
        device->dropped = false;
      } else if (event.type == EV_KEY) read_button(device, event.code, event.value != 0);
      else if (event.type == EV_ABS && event.code < ABS_CNT) read_axis(device, event.code, event.value);
      else continue;
    }
    device->changed = true;
  }
  return true;
}

static uint64_t monotonic_ms(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return (uint64_t)time.tv_sec * 1000 + (uint64_t)time.tv_nsec / 1000000;
}

int main(void) {
  struct controller devices[GP_FAMILIES] = {0};
  for (int index = 0; index < GP_FAMILIES; index++) devices[index].fd = -1;
  uint64_t next_scan = 0;
  char command[32];
  size_t used = 0;
  bool running = true;
  bool report = true;
  gp_log("Linux gamepad helper ready");
  while (running) {
    struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
    const int ready = poll(&input, 1, 16);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) break;
    if (ready > 0) {
      char bytes[128];
      const ssize_t length = read(STDIN_FILENO, bytes, sizeof(bytes));
      if (length <= 0) break;
      for (ssize_t index = 0; index < length; index++) {
        const char byte = bytes[index];
        if (byte == '\r') continue;
        if (byte == '\n') {
          if (used == 4 && memcmp(command, "stop", 4) == 0) running = false;
          if (used == 5 && memcmp(command, "probe", 5) == 0) report = true;
          used = 0;
        } else if (used < sizeof(command)) command[used++] = byte;
      }
    }
    if (!running) break;
    const uint64_t now = monotonic_ms();
    if (report || now >= next_scan) {
      scan_kind(devices, "event", false);
      scan_kind(devices, "js", true);
      next_scan = now + 1000;
      if (report) gp_log("Linux gamepad probe complete");
    }
    for (int index = 0; index < GP_FAMILIES; index++) {
      struct controller *device = &devices[index];
      if (device->fd < 0) continue;
      if (!poll_controller(device)) {
        gp_presence(device->family, NULL, NULL, -1, NULL);
        close(device->fd);
        device->fd = -1;
        next_scan = 0;
        continue;
      }
      if (report) gp_presence(device->family, device->name, device->transport, -1, "unknown");
      if (report || device->changed) gp_emit_frame(device->family, &device->frame);
      device->changed = false;
    }
    report = false;
  }
  for (int index = 0; index < GP_FAMILIES; index++) if (devices[index].fd >= 0) close(devices[index].fd);
  return 0;
}
