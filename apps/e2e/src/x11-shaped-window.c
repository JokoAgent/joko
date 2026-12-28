// Private Xvfb fixture. Keep two undecorated windows stacked until stdin closes.
#include <stdio.h>
#include <stdlib.h>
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
  puts("ready");
  fflush(stdout);
  getchar();
  xcb_disconnect(connection);
  return 0;
}
