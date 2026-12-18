#ifndef JOKO_GAMEPAD_PROTOCOL_H
#define JOKO_GAMEPAD_PROTOCOL_H

#include <stdbool.h>
#include <stdio.h>

enum gp_family { GP_XBOX, GP_PLAYSTATION, GP_NINTENDO, GP_GENERIC, GP_FAMILIES };
enum gp_button {
  GP_A, GP_B, GP_X, GP_Y, GP_LB, GP_RB, GP_LT, GP_RT, GP_VIEW, GP_MENU,
  GP_HOME, GP_LS, GP_RS, GP_UP, GP_DOWN, GP_LEFT, GP_RIGHT, GP_BUTTONS
};
enum gp_axis { GP_LX, GP_LY, GP_RX, GP_RY, GP_AXES };

struct gp_frame {
  bool buttons[GP_BUTTONS];
  double axes[GP_AXES];
  double left_trigger;
  double right_trigger;
};

static const char *const gp_families[] = { "xbox", "playstation", "nintendo", "generic" };
static const char *const gp_buttons[] = {
  "a", "b", "x", "y", "lb", "rb", "lt", "rt", "view", "menu",
  "xbox", "ls", "rs", "dpadUp", "dpadDown", "dpadLeft", "dpadRight"
};

static inline double gp_clamp(double value, double minimum, double maximum) {
  if (value != value || value < minimum) return minimum;
  return value > maximum ? maximum : value;
}

static inline double gp_signed_axis(int value) {
  return gp_clamp(value < 0 ? value / 32768.0 : value / 32767.0, -1.0, 1.0);
}

static inline void gp_json_text(const char *text) {
  putchar('"');
  for (const unsigned char *ch = (const unsigned char *)text; *ch; ++ch) {
    if (*ch == '"' || *ch == '\\') putchar('\\');
    if (*ch >= 32 && *ch != 127) putchar(*ch);
  }
  putchar('"');
}

static inline void gp_presence(enum gp_family family, const char *name, const char *transport, int battery, const char *battery_state) {
  printf("{\"kind\":\"presence\",\"family\":\"%s\",\"present\":%s", gp_families[family], name ? "true" : "false");
  if (name) {
    fputs(",\"name\":", stdout);
    gp_json_text(name);
    printf(",\"category\":\"%s\",\"transport\":\"%s\",\"batteryState\":\"%s\"", gp_families[family], transport, battery_state);
    if (battery >= 0 && battery <= 100) printf(",\"batteryPercentage\":%d", battery);
  }
  puts("}");
  fflush(stdout);
}

static inline void gp_emit_frame(enum gp_family family, const struct gp_frame *frame) {
  printf("{\"kind\":\"frame\",\"family\":\"%s\",\"buttons\":{", gp_families[family]);
  for (int index = 0; index < GP_BUTTONS; index++) {
    printf("%s\"%s\":%s", index ? "," : "", gp_buttons[index], frame->buttons[index] ? "true" : "false");
  }
  printf("},\"axes\":{\"lx\":%.6f,\"ly\":%.6f,\"rx\":%.6f,\"ry\":%.6f},\"ltAnalog\":%.6f,\"rtAnalog\":%.6f}\n",
    gp_clamp(frame->axes[GP_LX], -1, 1), gp_clamp(frame->axes[GP_LY], -1, 1), gp_clamp(frame->axes[GP_RX], -1, 1),
    gp_clamp(frame->axes[GP_RY], -1, 1), gp_clamp(frame->left_trigger, 0, 1), gp_clamp(frame->right_trigger, 0, 1));
  fflush(stdout);
}

static inline void gp_log(const char *message) {
  fputs("{\"kind\":\"log\",\"level\":\"debug\",\"message\":", stdout);
  gp_json_text(message);
  puts("}");
  fflush(stdout);
}

#endif
