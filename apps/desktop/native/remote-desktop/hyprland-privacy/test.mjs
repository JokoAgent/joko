import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const compiler = process.env.CXX || "c++";
const msvc = /(?:^|[\\/])cl(?:\.exe)?$/iu.test(compiler);
function compileAndRun(source, directory, includes = []) {
  const binary = path.join(directory, msvc ? "test.exe" : "test");
  const args = msvc
    ? ["/nologo", "/std:c++20", "/EHsc", "/W4", ...includes.map(value => `/I${value}`),
      source, `/Fo${path.join(directory, "test.obj")}`, `/Fe${binary}`]
    : ["-std=c++20", "-fsanitize=address,undefined", "-g",
      ...includes.flatMap(value => ["-I", value]), source, "-o", binary];
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  const execution = spawnSync(binary, [], { encoding: "utf8", timeout: 60_000 });
  assert.equal(execution.status, 0, execution.stderr || execution.stdout || String(execution.error));
}

function fragment(main, start, end) {
  const from = main.indexOf(start);
  const to = main.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing privacy fragment: ${start}`);
  return main.slice(from, to);
}

test('missing text and artwork textures never dereference null or shift label indices', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-privacy-textures-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    // Compile the actual rendering fragments against failing texture providers.
    // This exercises both allocation and centered draw paths; the Linux compiler adds sanitizers.
    const main = fs.readFileSync(path.join(root, 'main.cpp'), 'utf8');
    const artwork = fragment(main, 'static SP<ITexture> artwork(', 'static bool active()');
    const labels = fragment(main, '  if (texts.empty()) {', '  bool dialog =');
    const draw = fragment(main, '  auto text =', '\n  };') + '\n  };';
    assert.ok(artwork && labels && draw.includes('renderTexture'));
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(
      source,
      `
#include <algorithm>
#include <cassert>
#include <memory>
#include <string>
#include <vector>
template<class T> using SP = std::shared_ptr<T>;
struct ITexture { struct { double x=100, y=20; } m_size; int m_imageDescription=0; };
struct CBox { double x,y,w,h; };
namespace NColorManagement { constexpr int DEFAULT_SRGB_IMAGE_DESCRIPTION=7; }
constexpr int CAIRO_STATUS_READ_ERROR=1, CAIRO_STATUS_SUCCESS=0;
int destroyed=0;
template<class F> void* cairo_image_surface_create_from_png_stream(F, void*) { return nullptr; }
int cairo_surface_status(void*) { return CAIRO_STATUS_SUCCESS; }
void cairo_surface_destroy(void*) { ++destroyed; }
struct Renderer {
  std::vector<CBox> boxes;
  bool failArtwork=true;
  SP<ITexture> createTexture(void*) { return failArtwork ? nullptr : std::make_shared<ITexture>(); }
  SP<ITexture> renderText(const std::string& label, int, int, bool, const char*, int) {
    return label=="missing" ? nullptr : std::make_shared<ITexture>();
  }
  void renderTexture(SP<ITexture> texture, CBox box, int) { assert(texture); boxes.push_back(box); }
} renderer;
auto* g_pHyprRenderer=&renderer;
int foreground() { return 0; }
${artwork}
void check(std::vector<std::string> labels) {
  std::vector<SP<ITexture>> texts;
  ${labels}
  assert(texts.size()==labels.size());
  double scale=2;
  auto* self=&renderer;
  ${draw}
  renderer.boxes.clear();
  text(99, 200, 30, true);
  assert(renderer.boxes.empty());
  for (size_t i=0;i<labels.size();++i) {
    const auto before=renderer.boxes.size();
    for (bool centered : {false,true}) {
      text(i,200,30,centered);
      if (!texts[i]) { assert(renderer.boxes.size()==before); continue; }
      assert(texts[i]->m_imageDescription==7);
      const auto box=renderer.boxes.back();
      assert(box.x==(centered?300:400) && box.y==60 && box.w==200 && box.h==40);
    }
  }
}
int main() {
  check({"missing","missing","missing","missing","missing","missing"});
  check({"missing","ok","ok","missing","ok","missing"});
  check({"ok","missing","missing","ok","missing","ok"});
  check({});
  assert(!artwork(nullptr,0) && destroyed==1);
  renderer.failArtwork=false;
  assert(artwork(nullptr,0)->m_imageDescription==7 && destroyed==2);
}
`,
    );
    compileAndRun(source, directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a lost heartbeat leaves an unattended mask in place until the compositor owns authentication', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-privacy-handoff-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const main = fs.readFileSync(path.join(root, 'main.cpp'), 'utf8');
    const tick = fragment(main, 'static int tick(void *)', 'APICALL EXPORT std::string PLUGIN_API_VERSION()');
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(source, `
#include "gate.hpp"
#include <cassert>
#include <string>
PrivacyGate gate;
std::string token, lockedToken;
auto heartbeat = PrivacyGate::Clock::now();
unsigned locks = 0, updates = 0;
struct Session {
  bool confirmed = false;
  bool isSessionLocked() { return confirmed; }
} session;
Session *g_pSessionLockManager = &session;
bool active() { return gate.phase != PrivacyGate::Off; }
void reapLocker() {}
void requestSessionLock() { ++locks; }
void stop() { gate.stop(); token.clear(); }
int watchdog = 0;
void wl_event_source_timer_update(int, int delay) { assert(delay == 500); ++updates; }
${tick}
int main() {
  gate.phase = PrivacyGate::Active;
  heartbeat -= std::chrono::seconds(7);
  tick(nullptr);
  assert(!active() && locks == 0);
  gate.phase = PrivacyGate::Active;
  gate.away = true;
  token = "first";
  tick(nullptr);
  assert(active() && locks == 1 && lockedToken.empty());
  heartbeat = PrivacyGate::Clock::now();
  tick(nullptr);
  assert(active() && locks == 2 && lockedToken.empty());
  session.confirmed = true;
  tick(nullptr);
  assert(!active() && token.empty() && locks == 2 && lockedToken == "first");
  session.confirmed = false;
  token = "second";
  gate.phase = PrivacyGate::Active;
  gate.away = true;
  tick(nullptr);
  assert(active() && lockedToken != token && locks == 2 && updates == 5);
}
`);
    compileAndRun(source, directory, [root]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('physical triggers and held edges never reach the remote application or confirm themselves', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-privacy-gate-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(
      source,
      `
#include "gate.hpp"
#include <cassert>
int main() {
  PrivacyGate gate;
  assert(!gate.consume(true, 28, true, true));
  gate.phase=PrivacyGate::Active;
  assert(!gate.consume(false, 28, true, true)); // remote Enter is ordinary input
  assert(gate.phase==PrivacyGate::Active);
  assert(!gate.consume(true, 42, false, false)); // release held before activation
  assert(gate.consume(true, 28, true, true));
  assert(gate.phase==PrivacyGate::Pending && gate.held.contains(28));
  assert(gate.consume(false, 28, true, true));
  assert(!gate.consume(false, 30, false, false)); // drain old helper before dialog
  gate.phase=PrivacyGate::Confirming;
  assert(gate.consume(true, 28, true, true)); // repeated initiating Enter
  assert(gate.held.contains(28));
  assert(gate.consume(true, 28, false, false));
  assert(!gate.held.contains(28));
  assert(gate.consume(false, 28, true, true)); // injected Enter cannot confirm
  assert(gate.consume(false, 30, false, false)); // full fence while confirming
  gate.phase=PrivacyGate::Resume;
  assert(gate.consume(true, 1, true, true));
  gate.phase=PrivacyGate::Active;
  assert(gate.consume(true, 1, false, false)); // dialog release cannot leak
  assert(gate.phase==PrivacyGate::Active);
  gate.phase=PrivacyGate::Disconnect;
  assert(gate.consume(false, 30, true, true));
  gate.stop();
  assert(gate.held.empty() && !gate.consume(true, 30, true, true));

  const auto start = PrivacyGate::Clock::now();
  gate.observe(true, start);
  gate.observe(false, start + std::chrono::seconds(29));
  assert(gate.idleMs(start + std::chrono::seconds(30)) == 30000);
  gate.observe(true, start + std::chrono::milliseconds(29999));
  assert(gate.idleMs(start + std::chrono::seconds(30)) == 1);
  gate.phase = PrivacyGate::Active;
  assert(!gate.needsLock(true) && gate.canStop(false));
  gate.away = true;
  assert(!gate.consume(false, 20, true, true));
  assert(gate.phase == PrivacyGate::Active && !gate.needsLock(false));
  assert(gate.consume(true, 20, true, true));
  assert(gate.needsLock(false) && !gate.canStop(false));
  assert(gate.consume(false, 20, false, false));
  assert(gate.canStop(true));
  gate.stop();
  assert(!gate.away && gate.held.empty());
  gate.phase = PrivacyGate::Active;
  gate.away = true;
  assert(gate.needsLock(true) && gate.phase == PrivacyGate::Pending);
  assert(gate.needsLock(false) && !gate.canStop(false));
}
`,
    );
    compileAndRun(source, directory, [root]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('privacy confirmation moves the local cursor only and accepts auto-mapped physical touch', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-privacy-confirmation-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const main = fs.readFileSync(path.join(root, 'main.cpp'), 'utf8');
    const dialog = fragment(main, 'static double dialogScale(', 'static void keyboard(');
    const motion = fragment(main, 'static void motion(', 'static void warp(');
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(source, `
#include "gate.hpp"
#include <algorithm>
#include <cassert>
#include <cmath>
#include <limits>
#include <memory>
#include <string>
#include <vector>

struct Vector2D {
  double x, y;
  Vector2D operator+(Vector2D other) const { return {x + other.x, y + other.y}; }
  Vector2D operator-(Vector2D other) const { return {x - other.x, y - other.y}; }
  Vector2D operator*(Vector2D other) const { return {x * other.x, y * other.y}; }
  Vector2D operator/(double scale) const { return {x / scale, y / scale}; }
};
struct Monitor {
  std::string m_name;
  Vector2D m_position, m_size, m_transformedSize;
  bool physical = true;
  float m_scale = 1.f;
  bool enabled() const { return true; }
};
using PHLMONITOR = std::shared_ptr<Monitor>;
namespace State {
struct MonitorState {
  std::vector<PHLMONITOR> monitors;
  const auto &allMonitors() const { return monitors; }
} state;
MonitorState *monitorState() { return &state; }
}
namespace Pointer {
struct Manager {
  Vector2D cursor{100, 100};
  unsigned captureEvents = 0;
  Vector2D position() const { return cursor; }
  void warpTo(Vector2D point) { cursor = point; }
  void move(Vector2D delta) { ++captureEvents; warpTo(cursor + delta); }
};
auto manager = std::make_unique<Manager>();
std::unique_ptr<Manager> &mgr() { return manager; }
}
struct IPointer {
  struct SMotionEvent { Vector2D delta; std::shared_ptr<IPointer> device; };
  bool synthetic = false;
  bool isVirtual() const { return synthetic; }
};
struct ITouch {
  struct SDownEvent { Vector2D pos; std::shared_ptr<ITouch> device; };
  std::string m_boundOutput;
  bool synthetic = false;
  bool isVirtual() const { return synthetic; }
};
namespace Event { struct SCallbackInfo { bool cancelled = false; }; }
PrivacyGate gate;
bool active() { return gate.phase != PrivacyGate::Off; }
bool physicalOutput(PHLMONITOR monitor) { return monitor->physical; }
bool consume(bool physical, unsigned key, bool down, bool trigger) { return gate.consume(physical, key, down, trigger); }
void choose(bool disconnect) { gate.phase = disconnect ? PrivacyGate::Disconnect : PrivacyGate::Resume; }
struct CInputManager {};
unsigned forwarded = 0;
void original(CInputManager *, IPointer::SMotionEvent) { ++forwarded; }
struct { void *m_original; } hook{reinterpret_cast<void *>(original)};
auto *moveHook = &hook;

${dialog}
${motion}

int main() {
  auto mouse = std::make_shared<IPointer>();
  auto remote = std::make_shared<IPointer>(IPointer{true});
  motion(nullptr, {{10, -5}, mouse});
  assert(forwarded == 1);
  const auto physicalAt = gate.lastInput;
  gate.phase = PrivacyGate::Active;
  motion(nullptr, {{10, -5}, remote});
  assert(gate.lastInput == physicalAt);
  motion(nullptr, {{10, -5}, mouse});
  gate.away = true;
  gate.phase = PrivacyGate::Pending;
  motion(nullptr, {{10, -5}, remote});
  gate.away = false;
  assert(forwarded == 2 && Pointer::manager->cursor.x == 100);
  gate.phase = PrivacyGate::Confirming;
  motion(nullptr, {{10, -5}, mouse});
  motion(nullptr, {{std::numeric_limits<double>::quiet_NaN(), 2}, mouse});
  motion(nullptr, {{20, 20}, remote});
  assert(Pointer::manager->cursor.x == 110 && Pointer::manager->cursor.y == 97);
  assert(forwarded == 2 && Pointer::manager->captureEvents == 0);

  State::state.monitors = {
    std::make_shared<Monitor>(Monitor{"virtual", {0, 0}, {800, 500}, {800, 500}, false}),
    std::make_shared<Monitor>(Monitor{"laptop", {0, 0}, {800, 500}, {800, 500}}),
    std::make_shared<Monitor>(Monitor{"external", {800, 0}, {1600, 900}, {1600, 900}}),
  };
  const auto checkTouch = [](std::string output, Vector2D position, PrivacyGate::Phase expected, bool synthetic = false) {
    gate.phase = PrivacyGate::Confirming;
    Event::SCallbackInfo info;
    touchDown({position, std::make_shared<ITouch>(ITouch{output, synthetic})}, info);
    assert(info.cancelled && gate.phase == expected);
  };
  checkTouch("", {.25, .62}, PrivacyGate::Resume);
  checkTouch("[[Auto]]", {.25, .62}, PrivacyGate::Resume);
  checkTouch("external", {.4, .57}, PrivacyGate::Resume);
  checkTouch("virtual", {.25, .62}, PrivacyGate::Confirming);
  checkTouch("missing", {.25, .62}, PrivacyGate::Confirming);
  checkTouch("[[Auto]]", {.25, .62}, PrivacyGate::Confirming, true);
  Pointer::manager->warpTo({1000, 100});
  checkTouch("[[Auto]]", {.61, .57}, PrivacyGate::Disconnect);
}
`);
    compileAndRun(source, directory, [root]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
