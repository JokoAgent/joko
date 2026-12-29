// Only run on the packaged test's private Xvfb display.
#include <stdlib.h>
#include <X11/Xlib.h>
#include <X11/keysym.h>
#include <X11/extensions/XTest.h>

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  char *end;
  Window target = strtoul(argv[1], &end, 10);
  if (!target || *end) return 1;
  Display *display = XOpenDisplay(NULL);
  if (!display) return 2;
  KeyCode escape = XKeysymToKeycode(display, XK_Escape);
  if (!escape) return 3;
  // The keydown can cause Electron to destroy this X window. Keep its focus
  // and lifetime fixed until X has routed both halves of this one keystroke.
  XGrabServer(display);
  Window focus;
  int revert;
  XGetInputFocus(display, &focus, &revert);
  int result = 4;
  if (focus == target) {
    int down = XTestFakeKeyEvent(display, escape, True, CurrentTime);
    int up = XTestFakeKeyEvent(display, escape, False, CurrentTime);
    result = down && up ? 0 : 5;
  }
  XUngrabServer(display);
  XSync(display, False);
  XCloseDisplay(display);
  return result;
}
