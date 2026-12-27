"""Run the shipped Portal client against a separate private D-Bus service."""
import json
import subprocess
import sys
import threading

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

DBusGMainLoop(set_as_default=True)
BUS = dbus.SessionBus()
NAME = dbus.service.BusName("org.freedesktop.portal.Desktop", BUS, do_not_queue=True)
ROOT = "/org/freedesktop/portal/desktop"
API = "org.freedesktop.portal.GlobalShortcuts"
SESSION = "org.freedesktop.portal.Session"
REQUEST = "org.freedesktop.portal.Request"
ACTION = "voice-input"
LOOP = GLib.MainLoop()
objects = []
closed = []
errors = []


def item_path(kind, sender, token):
    return ROOT + "/" + kind + "/" + sender[1:].replace(".", "_") + "/" + token


class Reply(dbus.service.Object):
    @dbus.service.signal(REQUEST, signature="ua{sv}")
    def Response(self, code, details):
        pass


def respond(sender, options, details, code=0):
    path = item_path("request", sender, options["handle_token"])
    request = Reply(BUS, path)
    objects.append(request)
    # Deliberately signal before returning the handle.
    request.Response(code, details)
    return path


class Session(dbus.service.Object):
    @dbus.service.method(SESSION)
    def Close(self):
        closed.append(self.__dbus_object_path__)
        self.Closed()

    @dbus.service.signal(SESSION)
    def Closed(self):
        pass


def rows(label):
    return dbus.Array([(ACTION, {"trigger_description": label})], signature="(sa{sv})")


class Desktop(dbus.service.Object):
    version = 2
    binds = 0

    @dbus.service.method("org.freedesktop.host.portal.Registry", in_signature="sa{sv}")
    def Register(self, app_id, _options):
        assert app_id == "joko"

    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
    def Get(self, interface, prop):
        assert (interface, prop) == (API, "version")
        return dbus.UInt32(self.version)

    @dbus.service.method(API, in_signature="a{sv}", out_signature="o", sender_keyword="sender")
    def CreateSession(self, options, sender=None):
        path = item_path("session", sender, options["session_handle_token"])
        objects.append(Session(BUS, path))
        return respond(sender, options, {"session_handle": path})

    @dbus.service.method(API, in_signature="oa{sv}", out_signature="o", sender_keyword="sender")
    def ListShortcuts(self, session, options, sender=None):
        return respond(sender, options, {"shortcuts": dbus.Array([], signature="(sa{sv})")})

    @dbus.service.method(API, in_signature="oa(sa{sv})sa{sv}", out_signature="o", sender_keyword="sender")
    def BindShortcuts(self, session, shortcuts, parent, options, sender=None):
        self.binds += 1
        assert session not in closed and not parent and len(shortcuts) == 1
        name, props = shortcuts[0]
        assert name == ACTION and props["preferred_trigger"] == "CTRL+ALT+space" and props["description"] == "Voice Input"
        if self.binds == 3:
            return respond(sender, options, {}, 1)
        return respond(sender, options, {"shortcuts": rows("Ctrl+Alt+Space" if self.binds == 1 else "")})

    @dbus.service.method(API, in_signature="osa{sv}")
    def ConfigureShortcuts(self, session, parent, options):
        assert self.version == 2 and session not in closed and not parent
        self.Activated("/other", ACTION, 1, {})
        self.Activated(session, "other", 2, {})
        self.Activated(session, ACTION, 3, {})
        self.Deactivated(session, ACTION, 4, {})
        self.ShortcutsChanged(session, rows("Super+Z"))

    @dbus.service.signal(API, signature="osta{sv}")
    def Activated(self, session, name, timestamp, options):
        pass

    @dbus.service.signal(API, signature="osta{sv}")
    def Deactivated(self, session, name, timestamp, options):
        pass

    @dbus.service.signal(API, signature="oa(sa{sv})")
    def ShortcutsChanged(self, session, shortcuts):
        pass


desktop = Desktop(BUS, ROOT)


def check():
    try:
        for mode in ("list", "restore"):
            desktop.version = 2 if mode == "list" else 1
            with subprocess.Popen([sys.executable, "-I", "-B", "-u", sys.argv[1], "CTRL+ALT+space", mode, "en"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
                def read(expected):
                    got = json.loads(child.stdout.readline())
                    assert got == expected, (got, expected)

                def write(value):
                    child.stdin.write(json.dumps(value) + "\n")
                    child.stdin.flush()

                try:
                    if mode == "list":
                        read({"ready": True, "trigger": None})
                        assert desktop.binds == 0
                        write({"configure": 1})
                        read({"id": 1, "result": "configured", "trigger": "Ctrl+Alt+Space"})
                        write({"configure": 2})
                        read({"id": 2, "result": "opened", "trigger": "Ctrl+Alt+Space"})
                        read({"pressed": True})
                        read({"pressed": False})
                        read({"changed": True, "trigger": "Super+Z"})
                    else:
                        read({"ready": True, "trigger": ""})
                        write({"configure": 3})
                        read({"id": 3, "result": "cancelled", "trigger": ""})
                    write({"stop": True})
                    assert child.wait(timeout=6) == 0
                finally:
                    if child.poll() is None:
                        child.kill()
        assert desktop.binds == 4 and len(set(closed)) == 5, (desktop.binds, closed)
    except BaseException as error:
        errors.append(error)
    finally:
        GLib.idle_add(LOOP.quit)


worker = threading.Thread(target=check, daemon=True)
worker.start()
GLib.timeout_add_seconds(35, LOOP.quit)
LOOP.run()
worker.join(timeout=1)
assert not worker.is_alive(), "Portal fixture timed out"
if errors:
    raise errors[0]
print("Verified portal v1 and v2 binding, cancellation, restore, activation scope, changes and session retirement.")
