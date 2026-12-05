const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { patchAppDelegate, sceneManifest } = require('../plugins/with-carplay.cjs');

test('the installed Expo template starts exactly one shared React factory for either scene', () => {
  const expoDirectory = path.dirname(require.resolve('expo/package.json'));
  const original = execFileSync('tar', ['-xOzf', 'template.tgz', 'package/ios/HelloWorld/AppDelegate.swift'], { cwd: expoDirectory, encoding: 'utf8' });
  const generated = patchAppDelegate(original);
  assert.equal(patchAppDelegate(generated), generated);
  assert.equal(generated.match(/factory\.startReactNative\(/g)?.length, 1);
  assert.match(generated, /JokoCarPlayBootstrap\.start = \{ window in/);
  assert.doesNotMatch(generated, /window = UIWindow\(frame: UIScreen.main.bounds\)/);
});

test('car configuration keeps the phone scene, existing background modes and app capabilities', () => {
  const plist = { UIBackgroundModes: ['fetch'], UIApplicationSceneManifest: { UISceneConfigurations: { external: ['original'] } } };
  const result = sceneManifest(plist);
  assert.deepEqual(result.UIBackgroundModes, ['fetch', 'audio']);
  const scenes = result.UIApplicationSceneManifest.UISceneConfigurations;
  assert.equal(scenes.UIWindowSceneSessionRoleApplication[0].UISceneDelegateClassName, 'JokoCarPlayPhoneSceneDelegate');
  assert.equal(scenes.CPTemplateApplicationSceneSessionRoleApplication[0].UISceneDelegateClassName, 'JokoCarPlaySceneDelegate');
  assert.deepEqual(scenes.external, ['original']);
  assert.deepEqual(plist.UIBackgroundModes, ['fetch']);
});
