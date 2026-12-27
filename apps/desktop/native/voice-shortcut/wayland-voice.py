#!/usr/bin/python3
"""One desktop portal connection and one global voice action, owned by stdin."""
import json
import os
import re
import secrets
import signal
import sys


def send(**fields):
    print(json.dumps(fields, ensure_ascii=True, separators=(",", ":")), flush=True)


try:
    from gi.repository import Gio, GLib
except ImportError:
    send(error="dependency")
    sys.exit(1)


DEST = "org.freedesktop.portal.Desktop"
ROOT = "/org/freedesktop/portal/desktop"
API = "org.freedesktop.portal.GlobalShortcuts"
SESSION = "org.freedesktop.portal.Session"
REQUEST = "org.freedesktop.portal.Request"
ACTION = "voice-input"
DBUS = "org.freedesktop.DBus"
V = GLib.Variant


def token():
    return "joko_" + secrets.token_hex(16)


def text(value):
    return V("s", value)


def voice_binding(rows):
    for name, metadata in rows:
        if name == ACTION:
            label = metadata.get("trigger_description", "")
            return label[:256] if isinstance(label, str) else ""
    return None


class VoicePortal:
    def __init__(self, preferred, restore, description):
        self.preferred = preferred
        self.restore = restore
        self.description = description
        self.session = None
        self.binding = None
        self.request = None
        self.line = b""
        self.loop = GLib.MainLoop()
        self.stopped = False
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.bus.connect("closed", lambda *_: self.stop())
        self.bus.set_exit_on_close(False)
        self.bus.signal_subscribe(DBUS, DBUS, "NameOwnerChanged", "/org/freedesktop/DBus",
                                  DEST, Gio.DBusSignalFlags.NONE, self.owner_changed)
        # Registry is optional. Old portals identify the process themselves.
        try:
            self.call(DEST, ROOT, "org.freedesktop.host.portal.Registry", "Register",
                      V("(sa{sv})", ("joko", {})))
        except GLib.Error:
            pass
        self.owner, = self.call(DBUS, "/org/freedesktop/DBus", DBUS, "GetNameOwner", V("(s)", (DEST,)))
        self.version, = self.call(self.owner, ROOT, "org.freedesktop.DBus.Properties", "Get",
                                  V("(ss)", (API, "version")))
        for interface, path in [(REQUEST, None), (SESSION, None), (API, ROOT)]:
            self.bus.signal_subscribe(self.owner, interface, None, path, None,
                                      Gio.DBusSignalFlags.NONE, self.receive)

    def call(self, service, path, interface, method, data=None):
        answer = self.bus.call_sync(service, path, interface, method, data, None,
                                    Gio.DBusCallFlags.NONE, 4000, None)
        return answer.unpack()

    def close(self, path, interface):
        if not path or self.bus.is_closed():
            return
        try:
            self.call(self.owner, path, interface, "Close")
        except GLib.Error:
            pass

    def stop(self, *_):
        if not self.stopped:
            self.stopped = True
            if self.request:
                self.close(self.request[0], REQUEST)
                self.request = None
            self.close(self.session, SESSION)
            self.session = None
            self.loop.quit()
        return False

    def owner_changed(self, _bus, _sender, _path, _iface, _event, params):
        target, old, new = params.unpack()
        if target == DEST and old == self.owner and new != old:
            self.stop()

    def begin(self, name, signature, args, done, options=None):
        if self.request or self.stopped:
            raise RuntimeError("portal request in progress")
        props = {"handle_token": text(token()), **(options or {})}
        # Subscribe before calling. The main context only dispatches the queued
        # Response after call_sync returns the portal's actual request path.
        path, = self.call(self.owner, ROOT, API, name, V(signature, (*args, props)))
        if not path.startswith(ROOT + "/request/"):
            raise ValueError("unexpected portal request")
        self.request = (path, done)

    def create(self, next_step):
        def created(code, details):
            handle = details.get("session_handle")
            if code or not isinstance(handle, str) or not handle.startswith(ROOT + "/session/"):
                self.failure(details)
                return
            self.session = handle
            next_step()

        self.begin("CreateSession", "(a{sv})", (), created, {"session_handle_token": text(token())})

    def failure(self, detail):
        message = str(detail).casefold()
        identity = any(term in message for term in ("app id", "app_id", "app-id", "notallowed"))
        send(error="identity" if identity else "unavailable")
        self.stop()

    def bind(self, done):
        entry = (ACTION, {"description": text(self.description), "preferred_trigger": text(self.preferred)})
        self.begin("BindShortcuts", "(oa(sa{sv})sa{sv})", (self.session, [entry], ""), done)

    def ready(self, code, details):
        self.binding = voice_binding(details.get("shortcuts", [])) if not code else None
        send(ready=True, trigger=self.binding)

    def listed(self, code, details):
        if self.restore or (not code and voice_binding(details.get("shortcuts", [])) is not None):
            self.bind(self.ready)
        else:
            self.ready(0, {})

    def configure(self, request_id):
        if self.request:
            send(id=request_id, result="busy", trigger=self.binding)
            return
        if self.version >= 2 and self.binding is not None:
            try:
                self.call(self.owner, ROOT, API, "ConfigureShortcuts", V("(osa{sv})", (self.session, "", {})))
                # Opening system settings does not imply a changed binding.
                send(id=request_id, result="opened", trigger=self.binding)
                return
            except GLib.Error:
                pass

        previous = self.binding

        def finish(code, details):
            result = "cancelled" if code == 1 else "failed" if code else "configured"
            self.binding = voice_binding(details.get("shortcuts", [])) if not code else None
            if code and previous is not None:
                def restored(restore_code, restored_details):
                    if not restore_code:
                        self.binding = voice_binding(restored_details.get("shortcuts", []))
                    send(id=request_id, result=result, trigger=self.binding)
                self.recreate(restored)
            else:
                send(id=request_id, result=result, trigger=self.binding)

        # A session accepts BindShortcuts once. A failed or cancelled attempt
        # may already have consumed it too.
        self.recreate(finish)

    def recreate(self, done):
        old, self.session = self.session, None
        self.close(old, SESSION)
        self.create(lambda: self.bind(done))

    def receive(self, _bus, sender, path, interface, event, parameters):
        if self.stopped or sender != self.owner:
            return
        try:
            if interface == REQUEST and event == "Response" and self.request and self.request[0] == path:
                _, done = self.request
                self.request = None
                done(*parameters.unpack())
            elif interface == SESSION and event == "Closed" and path == self.session:
                self.session = None
                self.stop()
            elif interface == API and path == ROOT and self.session:
                args = parameters.unpack()
                if not args or args[0] != self.session:
                    return
                if event == "ShortcutsChanged" and not self.request:
                    self.binding = voice_binding(args[1])
                    send(changed=True, trigger=self.binding)
                elif event in ("Activated", "Deactivated") and args[1] == ACTION and self.binding is not None:
                    send(pressed=event == "Activated")
        except Exception as error:
            self.failure(error)

    def read(self, fd, condition):
        try:
            chunk = os.read(fd, 4096)
            if not chunk or condition & GLib.IO_ERR:
                return self.stop()
            self.line += chunk
            if len(self.line) > 8192:
                return self.stop()
            while b"\n" in self.line:
                line, self.line = self.line.split(b"\n", 1)
                message = json.loads(line)
                if message == {"stop": True}:
                    return self.stop()
                request_id = message["configure"]
                if type(request_id) is not int or request_id < 1:
                    return self.stop()
                self.configure(request_id)
            return True
        except Exception as error:
            self.failure(error)
            return False

    def run(self):
        GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.read)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, self.stop)
        try:
            self.create(lambda: self.begin("ListShortcuts", "(oa{sv})", (self.session,), self.listed))
            self.loop.run()
        finally:
            self.stop()


if __name__ == "__main__":
    try:
        trigger, mode, locale = sys.argv[1:]
        if not re.fullmatch(r"[a-zA-Z0-9_+]{1,96}", trigger) or mode not in ("list", "restore"):
            raise ValueError()
        VoicePortal(trigger, mode == "restore", "语音输入" if locale == "zh-CN" else "Voice Input").run()
    except Exception as error:
        send(error="identity" if "notallowed" in str(error).casefold() else "unavailable")
        sys.exit(1)
