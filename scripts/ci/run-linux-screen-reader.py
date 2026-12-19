"""Observe the installed Orca speech driver and its private PulseAudio output during production Web tests."""
import array
import contextlib
import errno
import json
import os
from pathlib import Path
import pty
import re
import subprocess
import sys
import tempfile
import threading
import time


@contextlib.contextmanager
def process(*command, **kwargs):
    child = subprocess.Popen(command, **kwargs)
    try:
        yield child
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def run(root, command):
    # Use a private audio server, a single output-only sink and its monitor.
    # No hardware source, waveform, user speech or raw desktop log is retained.
    os.environ.update(XDG_RUNTIME_DIR=str(root), XDG_CONFIG_HOME=str(root / "config"),
                      XDG_DATA_HOME=str(root / "data"), GSETTINGS_BACKEND="memory",
                      XDG_CURRENT_DESKTOP="GNOME", LANG="C.UTF-8", LC_ALL="C.UTF-8",
                      PULSE_SERVER=f"unix:{root}/native", PULSE_SINK="joko_voice")
    os.environ.pop("NO_AT_BRIDGE", None)
    # In a fresh profile Orca starts Say All on every document load. Use
    # its keyboard-reading preference so a page being read in the background
    # cannot supply audio for a focus announcement. Leave focus speech,
    # voice, verbosity, roles and descriptions at their shipped defaults.
    preferences = root / "data" / "orca"
    preferences.mkdir(parents=True)
    (preferences / "user-settings.conf").write_text(json.dumps({
        "general": {"startingProfile": ["Default", "default"]},
        "profiles": {"default": {"profile": ["Default", "default"], "sayAllOnLoad": False,
                                 "keybindings": {}, "pronunciations": {}}},
        "keybindings": {}, "pronunciations": {},
    }))
    ready = threading.Event()
    marker = root / "active"
    marker.write_text("")
    lock = threading.Lock()

    def record(message):
        with lock:
            window = marker.read_text()
            if re.fullmatch(r"[a-f0-9-]{36}", window):
                with (root / window).open("a") as out:
                    print(json.dumps([time.time_ns() // 1_000_000, message]), file=out)

    def speech(stream):
        while True:
            try:
                line = stream.readline()
            except OSError as error:
                if error.errno == errno.EIO:  # last PTY writer closed
                    return
                raise
            if not line:
                return
            if b"ORCA: Starting Atspi main event loop" in line:
                ready.set()
            # Accept only final messages from the Speech Dispatcher driver.
            match = re.search(rb"SPEECH DISPATCHER: Speaking '(.*)' as string\s*$", line)
            if match:
                record(match[1].decode("utf-8", errors="replace"))

    def monitor(stream):
        while frame := stream.read(1600):
            if sum(abs(sample) > 200 for sample in array.array("h", frame)) >= 50:
                record(None)

    with contextlib.ExitStack() as stack:
        def start(*args, **kwargs):
            return stack.enter_context(process(*args, **kwargs))

        audio = start("pulseaudio", "--daemonize=no", "--exit-idle-time=-1", "--log-target=stderr",
                      "--use-pid-file=no", "-n", "-L", f"module-native-protocol-unix socket={root}/native",
                      "-L", "module-null-sink sink_name=joko_voice")
        for _ in range(100):
            if audio.poll() is not None:
                raise RuntimeError("The private PulseAudio server exited")
            if subprocess.run(["pactl", "info"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("The private PulseAudio server did not start")
        output = start("parec", "--device=joko_voice.monitor", "--raw", "--format=s16le",
                       "--channels=1", "--rate=16000", "--latency-msec=30", stdout=subprocess.PIPE)
        threading.Thread(target=monitor, args=(output.stdout,), daemon=True).start()
        # A PTY keeps Orca's own debug stream line-buffered. Discard everything
        # except the speech driver's strings emitted inside each focus window.
        master, slave = pty.openpty()
        stack.callback(os.close, slave)
        channel = os.fdopen(master, "rb")
        threading.Thread(target=speech, args=(channel,), daemon=True).start()
        reader = start("orca", "--enable=speech", "--disable=braille", "--speech-system=speechdispatcherfactory",
                       f"--debug-file={os.ttyname(slave)}", stdout=subprocess.DEVNULL)
        for _ in range(200):
            if reader.poll() is not None or output.poll() is not None:
                raise RuntimeError("Orca or the speech monitor exited during startup")
            if ready.wait(0.1):
                break
        else:
            raise RuntimeError("Orca did not enter the AT-SPI event loop")
        print("Orca AT-SPI session started with a private PulseAudio monitor", flush=True)
        result = subprocess.run(command, env={**os.environ, "JOKO_ORCA_SESSION": str(root)})
        if any(proc.poll() is not None for proc in (reader, output, audio)):
            raise RuntimeError("The screen reader or audio monitor stopped before the tests ended")
        return result.returncode


if __name__ == "__main__":
    if (sys.platform != "linux" or os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("RUNNER_OS") != "Linux"
            or not os.getenv("DBUS_SESSION_BUS_ADDRESS") or not re.fullmatch(r":\d+(\.\d+)?", os.getenv("DISPLAY", ""))
            or not os.access(os.getenv("JOKO_BROWSER_EXECUTABLE", ""), os.X_OK)
            or not (Path(os.environ["JOKO_MOUNTED_WEB_DIR"]) / "index.html").is_file() or len(sys.argv) < 2):
        sys.exit("Screen reader checks require an Actions Xvfb desktop, private D-Bus and production Web.")
    with tempfile.TemporaryDirectory(prefix="joko-orca-", dir=os.environ["RUNNER_TEMP"]) as temporary:
        sys.exit(run(Path(temporary), sys.argv[1:]))
