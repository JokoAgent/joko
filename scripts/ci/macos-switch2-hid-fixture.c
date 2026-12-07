#include <assert.h>
#include <stdio.h>
#include "../../apps/desktop/native/gamepad/switch2_usb.c"

static void assert_a_button(bool pressed) {
  Switch2UsbState state;
  switch2_usb_copy_state(&state);
  assert(state.present && state.a == pressed);
}

int main(void) {
  uint8_t report[17] = {0x30};
  const uint32_t report_id = report[0];
  hid_report(NULL, kIOReturnSuccess, NULL, kIOHIDReportTypeInput, report_id, report, sizeof(report));
  assert_a_button(false);

  report[5] = 0x04;
  hid_report(NULL, kIOReturnError, NULL, kIOHIDReportTypeInput, report_id, report, sizeof(report));
  assert_a_button(false);
  hid_report(NULL, kIOReturnSuccess, NULL, kIOHIDReportTypeFeature, report_id, report, sizeof(report));
  assert_a_button(false);
  hid_report(NULL, kIOReturnSuccess, NULL, kIOHIDReportTypeInput, report_id, NULL, 0);
  assert_a_button(false);

  hid_report(NULL, kIOReturnSuccess, NULL, kIOHIDReportTypeInput, report_id, report + 1, sizeof(report) - 1);
  assert_a_button(true);
  report[5] = 0;
  hid_report(NULL, kIOReturnSuccess, NULL, kIOHIDReportTypeInput, report_id, report, sizeof(report));
  assert_a_button(false);
  puts("Ignored failed, non-input and empty HID completions and preserved valid button transitions.");
  return 0;
}
