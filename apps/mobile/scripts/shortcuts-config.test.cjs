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
