const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const withWatchVoice = require("../plugins/with-watch-voice.cjs");

test("with-watch-voice computes watchkitapp bundle id and watchOS Info.plist metadata", () => {
  const config = { ios: { bundleIdentifier: "app.joko.mobile" } };
  assert.equal(withWatchVoice.watchBundleIdOf(config), "app.joko.mobile.watchkitapp");
  const info = withWatchVoice.watchAppInfo(config);
  assert.equal(info.WKApplication, true);
  assert.equal(info.WKCompanionAppBundleIdentifier, "app.joko.mobile");
  assert.deepEqual(info.WKBackgroundModes, ["audio"]);
  assert.match(info.NSMicrophoneUsageDescription, /Apple Watch/);
});

test("with-watch-voice is a no-op unless explicitly enabled and includes all Swift assets", () => {
  const original = { ios: { bundleIdentifier: "app.joko.mobile" }, plugins: [] };
  assert.equal(withWatchVoice(original, { enabled: false }), original);
  assert.equal(withWatchVoice(original), original);

  for (const file of ["JokoWatchApp.swift", "WatchVoiceController.swift", "WatchVoiceAudioEngine.swift"]) {
    assert.equal(fs.existsSync(path.join(__dirname, "../plugins/watch-voice", file)), true, `Missing ${file}`);
  }
  for (const file of ["JokoWatchVoiceCodec.swift", "JokoWatchVoiceSessionState.swift", "JokoWatchVoiceModule.swift"]) {
    assert.equal(fs.existsSync(path.join(__dirname, "../modules/joko-watch-voice/ios", file)), true, `Missing ${file}`);
  }
  assert.equal(fs.existsSync(path.join(__dirname, "../modules/joko-watch-voice/Package.swift")), true);
});
