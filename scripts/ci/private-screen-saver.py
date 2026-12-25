"""A lock-state service on the private bus of one hosted Desktop test."""
import os

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

if os.environ.get("JOKO_TEST_PLASMA_IDLE") != "1" or os.environ.get("GITHUB_ACTIONS") != "true":
    raise RuntimeError("The test requires its own Actions session bus.")

DBusGMainLoop(set_as_default=True)
session = dbus.SessionBus()


class ScreenSaver(dbus.service.Object):
    calls = 0

    @dbus.service.method("org.freedesktop.ScreenSaver", in_signature="", out_signature="b")
    def GetActive(self):
        self.calls += 1
        return self.calls >= 2


name = dbus.service.BusName("org.kde.screensaver", bus=session, do_not_queue=True)
service = ScreenSaver(name, "/ScreenSaver")
print("ready", flush=True)
GLib.MainLoop().run()
