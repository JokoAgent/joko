#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <IOKit/IOKitKeys.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/hid/IOHIDLib.h>

enum {
  MatchingHidService = 1,
  OtherHidService,
  MatchingUsbDevice,
  OtherUsbDevice,
  HidInterface,
  AncestorIterator
};
static const io_registry_entry_t matching_ancestors[] = {HidInterface, MatchingUsbDevice, IO_OBJECT_NULL};
static const io_registry_entry_t other_ancestors[] = {HidInterface, OtherUsbDevice, IO_OBJECT_NULL};
static const io_registry_entry_t *next_ancestor;
static unsigned registry_handles;
static bool registry_unchanged = true;

static io_service_t fixture_hid_service(IOHIDDeviceRef device) {
  return *(const io_service_t *)device;
}

static kern_return_t fixture_registry_id(io_registry_entry_t entry, uint64_t *registry_id) {
  assert(entry != IO_OBJECT_NULL);
  *registry_id = 1000 + entry;
  return KERN_SUCCESS;
}

static kern_return_t fixture_registry_iterator(io_registry_entry_t entry, const char *plane,
    IOOptionBits options, io_iterator_t *iterator) {
  assert(registry_handles == 0);
  assert(strcmp(plane, kIOServicePlane) == 0);
  assert(options == (kIORegistryIterateParents | kIORegistryIterateRecursively));
  next_ancestor = entry == MatchingHidService ? matching_ancestors : other_ancestors;
  *iterator = AncestorIterator;
  registry_handles++;
  return KERN_SUCCESS;
}

static io_object_t fixture_iterator_next(io_iterator_t iterator) {
  assert(iterator == AncestorIterator);
  io_object_t entry = *next_ancestor++;
  if (entry != IO_OBJECT_NULL) registry_handles++;
  return entry;
}

static bool fixture_iterator_valid(io_iterator_t iterator) {
  assert(iterator == AncestorIterator);
  return registry_unchanged;
}

static kern_return_t fixture_release(io_object_t object) {
  assert(object != IO_OBJECT_NULL && registry_handles > 0);
  registry_handles--;
  return KERN_SUCCESS;
}

#define IOHIDDeviceGetService fixture_hid_service
#define IORegistryEntryGetRegistryEntryID fixture_registry_id
#define IORegistryEntryCreateIterator fixture_registry_iterator
#define IOIteratorNext fixture_iterator_next
#define IOIteratorIsValid fixture_iterator_valid
#define IOObjectRelease fixture_release
#include "../../apps/desktop/native/gamepad/switch2_usb.c"
#undef IOHIDDeviceGetService
#undef IORegistryEntryGetRegistryEntryID
#undef IORegistryEntryCreateIterator
#undef IOIteratorNext
#undef IOIteratorIsValid
#undef IOObjectRelease

static void assert_a_button(bool pressed) {
  Switch2UsbState state;
  switch2_usb_copy_state(&state);
  assert(state.present && state.a == pressed);
}

static void check_usb_selection(void) {
  const io_service_t matching = MatchingHidService;
  const io_service_t other = OtherHidService;
  const io_service_t no_service = IO_OBJECT_NULL;
  HidDeviceMatch selected = { .usb_registry_id = 1000 + MatchingUsbDevice };

  pick_hid_for_usb(&other, &selected);
  pick_hid_for_usb(&no_service, &selected);
  assert(selected.device == NULL && registry_handles == 0);
  registry_unchanged = false;
  pick_hid_for_usb(&matching, &selected);
  assert(selected.device == NULL && registry_handles == 0);
  registry_unchanged = true;
  pick_hid_for_usb(&matching, &selected);
  pick_hid_for_usb(&other, &selected);
  assert((const void *)selected.device == &matching && registry_handles == 0);

  HidDeviceMatch reconnected = { .usb_registry_id = 1000 + OtherUsbDevice };
  pick_hid_for_usb(&matching, &reconnected);
  assert(reconnected.device == NULL && registry_handles == 0);
  pick_hid_for_usb(&other, &reconnected);
  assert((const void *)reconnected.device == &other && registry_handles == 0);
  puts("Matched HID reports only to the current USB device ancestry and rejected an invalidated traversal.");
}

enum StopPoint { RunInit, BeforeInit, DuringWrite, DuringRead };
static enum StopPoint stop_point;
static unsigned bulk_writes;
static unsigned bulk_reads;

static IOReturn fixture_write_pipe(void *self, UInt8 pipe, void *data, UInt32 size,
    UInt32 no_data_timeout, UInt32 completion_timeout) {
  assert(self == g_iface && pipe == g_pipe_out && data != NULL && size > 0);
  assert(no_data_timeout == SWITCH2_INIT_WRITE_TIMEOUT_MS && completion_timeout == no_data_timeout);
  bulk_writes++;
  if (stop_point == DuringWrite) atomic_store_explicit(&g_stop, true, memory_order_release);
  return kIOReturnSuccess;
}

static IOReturn fixture_read_pipe(void *self, UInt8 pipe, void *data, UInt32 *size,
    UInt32 no_data_timeout, UInt32 completion_timeout) {
  assert(self == g_iface && pipe == g_pipe_in && data != NULL && *size == 64);
  assert(no_data_timeout == SWITCH2_INIT_READ_TIMEOUT_MS && completion_timeout == no_data_timeout);
  bulk_reads++;
  if (stop_point == DuringRead) atomic_store_explicit(&g_stop, true, memory_order_release);
  return kIOUSBTransactionTimeout;
}

static void check_usb_initialization(enum StopPoint point, unsigned writes, unsigned reads) {
  IOUSBInterfaceInterface182 interface = { .WritePipeTO = fixture_write_pipe, .ReadPipeTO = fixture_read_pipe };
  IOUSBInterfaceInterface182 *interface_pointer = &interface;
  g_iface = &interface_pointer;
  g_pipe_out = 1;
  g_pipe_in = 2;
  stop_point = point;
  bulk_writes = bulk_reads = 0;
  atomic_store_explicit(&g_stop, point == BeforeInit, memory_order_release);

  assert(send_init() == (point == RunInit));
  assert(bulk_writes == writes && bulk_reads == reads);

  g_iface = NULL;
  g_pipe_out = g_pipe_in = 0;
  atomic_store_explicit(&g_stop, false, memory_order_release);
}

int main(void) {
  check_usb_selection();
  check_usb_initialization(RunInit, 10, 10);
  check_usb_initialization(BeforeInit, 0, 0);
  check_usb_initialization(DuringWrite, 1, 0);
  check_usb_initialization(DuringRead, 1, 1);
  puts("Kept timed USB initialization intact and stopped before the next transfer when canceled.");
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
