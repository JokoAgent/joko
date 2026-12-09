const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const withShortcuts = require("../plugins/with-shortcuts.cjs");
const withJokoHomeWidgets = require("../with-joko-home-widgets.cjs");

test("with-shortcuts generates valid Android static shortcuts XML and rejects invalid packages", () => {
  const xml = withShortcuts.buildAndroidShortcutsXml("app.joko.mobile");
  assert.match(xml, /joko_static_voice_new_task/);
  assert.match(xml, /joko_static_voice_call/);
  assert.match(xml, /joko_static_pending_tasks/);
  assert.match(xml, /android:targetPackage="app\.joko\.mobile"/);
  assert.match(xml, /android:targetClass="app\.joko\.shortcuts\.ShortcutLaunchActivity"/);
  assert.throws(() => withShortcuts.buildAndroidShortcutsXml("invalid package!"));
});

test("with-shortcuts attaches android.app.shortcuts meta-data idempotently", () => {
  const manifest = {
    manifest: {
      application: [
        {
          activity: [
            {
              $: { "android:name": ".MainActivity" },
              "intent-filter": [
                {
                  action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                  category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  withShortcuts.attachAndroidShortcutsMetaData(manifest);
  withShortcuts.attachAndroidShortcutsMetaData(manifest);
  const meta = manifest.manifest.application[0].activity[0]["meta-data"];
  assert.equal(meta.length, 1);
  assert.equal(meta[0].$["android:name"], "android.app.shortcuts");
  assert.equal(meta[0].$["android:resource"], "@xml/joko_shortcuts");
});

test("with-shortcuts merges Localizable.strings without duplicating existing keys", () => {
  const existing = '"Node" = "Custom Node";\n"Existing" = "Keep";\n';
  const incoming = '"Node" = "Node";\n"Partner" = "Partner";\n';
  const merged = withShortcuts.mergeStringsContent(existing, incoming);
  assert.match(merged, /"Node" = "Custom Node";/);
  assert.match(merged, /"Partner" = "Partner";/);
  assert.equal(merged.match(/"Node"/g)?.length, 1);
});

test("with-shortcuts assets and iOS ControlWidgets preserve the exact widgets App Group", () => {
  for (const file of withShortcuts.SOURCES) {
    const filePath = path.join(__dirname, "../plugins/shortcuts", file);
    assert.equal(fs.existsSync(filePath), true, `Missing Swift asset: ${file}`);
  }
  const appIntents = fs.readFileSync(path.join(__dirname, "../plugins/shortcuts/JokoAppIntents.swift"), "utf8");
  assert.match(appIntents, /\\\(JokoShortcutsStore\.maxAttachments\)/);
  assert.match(appIntents, /\\\(JokoShortcutsStore\.maxAttachmentBytes \/ \(1024 \* 1024\)\)/);
  assert.match(appIntents, /internal import JokoShortcuts/);

  const homeWidgets = fs.readFileSync(path.join(__dirname, "../native/ios/JokoControlWidgets.swift"), "utf8");
  assert.match(homeWidgets, /JokoHomeSurfaceGroup/);
  assert.match(homeWidgets, /joko-shortcuts-catalog\.json/);
  assert.equal(typeof withJokoHomeWidgets, "function");
});

function parseStringsKeys(content) {
  const keys = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)";\s*$/.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

test("shortcuts Localizable.strings cover all AppIntents and ControlWidgets keys in en and zh-Hans", () => {
  const enPath = path.join(__dirname, "../plugins/shortcuts/en.lproj/Localizable.strings");
  const zhPath = path.join(__dirname, "../plugins/shortcuts/zh-Hans.lproj/Localizable.strings");
  const enContent = fs.readFileSync(enPath, "utf8");
  const zhContent = fs.readFileSync(zhPath, "utf8");
  const enKeys = parseStringsKeys(enContent);
  const zhKeys = parseStringsKeys(zhContent);

  assert.deepEqual([...enKeys].sort(), [...zhKeys].sort());
  assert.ok(enKeys.length >= 85, `Expected comprehensive localization table, got ${enKeys.length} keys`);

  const requiredKeys = [
    "Attach up to %lld files.",
    "Each attachment must be nonempty and no larger than %lld MiB.",
    "Voice New Task",
    "Voice Call with Partner",
    "Voice Call",
    "Send Task",
    "Message Partner",
    "Get Task Status",
    "Get Account Quota",
    "Open Joko",
    "Launch Joko Control",
    "Choose which node starts the voice task.",
    "Choose which Partner to call.",
    "Choose which node receives the new task.",
    "Choose which Joko screen to open.",
    "Unlock iPhone to run this Joko shortcut.",
    "Connect to a Joko node first.",
    "status.waiting %lld",
    "status.unread %lld",
    "status.running %lld",
    "quota.todayTokens %@",
  ];
  for (const key of requiredKeys) {
    assert.equal(enKeys.includes(key), true, `Missing en key: ${key}`);
    assert.equal(zhKeys.includes(key), true, `Missing zh-Hans key: ${key}`);
  }
});

test("with-joko-home-widgets copies and registers en.lproj and zh-Hans.lproj into JokoHomeWidgets target", () => {
  const os = require("node:os");
  const tmpPlatformRoot = fs.mkdtempSync(path.join(os.tmpdir(), "joko-home-widgets-test-"));
  try {
    const buildPhases = [];
    const fileRefs = {
      enRef: { path: '"JokoHomeWidgets/en.lproj"', lastKnownFileType: "unknown" },
      zhRef: { path: '"JokoHomeWidgets/zh-Hans.lproj"', lastKnownFileType: "unknown" },
    };
    const fakeProject = {
      pbxNativeTargetSection: () => ({}),
      addTarget: (name) => ({
        uuid: "target-uuid",
        pbxNativeTarget: { name: `"${name}"`, buildConfigurationList: "cfg-list" },
      }),
      addBuildPhase: (files, type, comment, target) => {
        buildPhases.push({ files, type, comment, target });
      },
      pbxFileReferenceSection: () => fileRefs,
      pbxXCConfigurationList: () => ({
        "cfg-list": { buildConfigurations: [{ value: "debug-cfg" }] },
      }),
      pbxXCBuildConfigurationSection: () => ({
        "debug-cfg": { buildSettings: {} },
      }),
    };

    withJokoHomeWidgets.configureHomeWidgetsProject(fakeProject, {
      projectRoot: path.join(__dirname, ".."),
      platformProjectRoot: tmpPlatformRoot,
      extensionBundle: "app.joko.mobile.home-widgets",
      group: "group.app.joko.mobile.widgets",
      buildNumber: "7",
      version: "0.1.0",
    });

    const resourcesPhase = buildPhases.find(phase => phase.type === "PBXResourcesBuildPhase");
    assert.ok(resourcesPhase, "Expected PBXResourcesBuildPhase");
    assert.deepEqual(resourcesPhase.files, [
      "JokoHomeWidgets/en.lproj",
      "JokoHomeWidgets/zh-Hans.lproj",
    ]);
    assert.equal(fileRefs.enRef.lastKnownFileType, "folder");
    assert.equal(fileRefs.zhRef.lastKnownFileType, "folder");

    for (const lproj of ["en.lproj", "zh-Hans.lproj"]) {
      const copied = path.join(tmpPlatformRoot, "JokoHomeWidgets", lproj, "Localizable.strings");
      assert.equal(fs.existsSync(copied), true, `Missing copied ${lproj}/Localizable.strings`);
      const text = fs.readFileSync(copied, "utf8");
      assert.match(text, /"Attach up to %lld files\."/);
      assert.match(text, /"Voice Call"/);
    }
  } finally {
    fs.rmSync(tmpPlatformRoot, { recursive: true, force: true });
  }
});
