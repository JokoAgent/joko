// Private Xvfb fixture. Keep shaped and client-decorated windows alive until stdin closes.
#include <stdio.h>
#include <stdlib.h>
#include <poll.h>
#include <unistd.h>
#include <xcb/xcb.h>
#include <xcb/shape.h>

static void check(xcb_connection_t* connection, xcb_void_cookie_t cookie) {
  xcb_generic_error_t* error = xcb_request_check(connection, cookie);
  if (error || xcb_connection_has_error(connection)) exit(2);
}

static xcb_window_t show(xcb_connection_t* connection, xcb_screen_t* screen, int x, int y, int w, int h, uint32_t color) {
  xcb_window_t window = xcb_generate_id(connection);
  const uint32_t values[] = {color, 1};
  check(connection, xcb_create_window_checked(connection, XCB_COPY_FROM_PARENT, window, screen->root,
      x, y, w, h, 0, XCB_WINDOW_CLASS_INPUT_OUTPUT, screen->root_visual, XCB_CW_BACK_PIXEL | XCB_CW_OVERRIDE_REDIRECT, values));
  check(connection, xcb_map_window_checked(connection, window));
  return window;
}

int main(void) {
  xcb_connection_t* connection = xcb_connect(NULL, NULL);
  if (xcb_connection_has_error(connection)) return 1;
  xcb_screen_t* screen = xcb_setup_roots_iterator(xcb_get_setup(connection)).data;
  show(connection, screen, 180, 260, 400, 300, screen->white_pixel);
  xcb_window_t top = show(connection, screen, 200, 280, 320, 240, screen->black_pixel);
  xcb_rectangle_t bounding = {0, 0, 240, 240}, input = {0, 0, 320, 160};
  check(connection, xcb_shape_rectangles_checked(connection, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_BOUNDING,
      XCB_CLIP_ORDERING_UNSORTED, top, 0, 0, 1, &bounding));
  check(connection, xcb_shape_rectangles_checked(connection, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_INPUT,
      XCB_CLIP_ORDERING_UNSORTED, top, 0, 0, 1, &input));
  const char name[] = "_GTK_FRAME_EXTENTS";
  xcb_intern_atom_reply_t* atom = xcb_intern_atom_reply(connection,
      xcb_intern_atom(connection, 0, sizeof(name) - 1, name), NULL);
  if (!atom || !atom->atom) return 3;
  xcb_window_t frame = show(connection, screen, 660, 300, 240, 160, screen->white_pixel);
  xcb_window_t invalid = show(connection, screen, 660, 480, 240, 160, screen->black_pixel);
  const uint32_t extents[] = {7, 5, 13, 3}, overflow[] = {UINT32_MAX, 10, 0, 0};
  check(connection, xcb_change_property_checked(connection, XCB_PROP_MODE_REPLACE, frame,
      atom->atom, XCB_ATOM_CARDINAL, 32, 4, extents));
  check(connection, xcb_change_property_checked(connection, XCB_PROP_MODE_REPLACE, invalid,
      atom->atom, XCB_ATOM_CARDINAL, 32, 4, overflow));
  free(atom);
  puts("ready");
  fflush(stdout);
  struct pollfd watch[] = {{0, POLLIN, 0}, {xcb_get_file_descriptor(connection), POLLIN, 0}};
  while (poll(watch, 2, 75000) > 0 && !xcb_connection_has_error(connection)) {
    if (watch[0].revents) {
      char command;
      if (read(0, &command, 1) != 1 || command != 'm') break;
      // The recording test moves only this native window while paused.
      uint32_t x = 320;
      check(connection, xcb_configure_window_checked(connection, top, XCB_CONFIG_WINDOW_X, &x));
      puts("moved");
      fflush(stdout);
    }
    xcb_generic_event_t* event;
    while ((event = xcb_poll_for_event(connection))) {
      if ((event->response_type & 0x7f) == XCB_BUTTON_PRESS) {
        xcb_button_press_event_t* press = (xcb_button_press_event_t*)event;
        printf("%s %d %d %d\n", press->event == top ? "front" : "back", press->detail, press->root_x, press->root_y);
        fflush(stdout);
      }
      free(event);
    }
  }
  xcb_disconnect(connection);
  return 0;
}
