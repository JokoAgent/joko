const { withAppDelegate, withEntitlementsPlist, withInfoPlist } = require('expo/config-plugins');

// The pinned Expo template starts React in didFinishLaunching. In the opt-in app the
// phone and car scenes instead share this factory and whichever root it created first.
const expoStart = `    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)`;
const sceneStart = `    JokoCarPlayBootstrap.setWindow = { [weak self] window in self?.window = window }
    JokoCarPlayBootstrap.start = { window in
      factory.startReactNative(withModuleName: "main", in: window, launchOptions: launchOptions)
    }
    JokoShortcutsBootstrap.ensureHeadlessStart = { JokoCarPlayBootstrap.ensureStarted() }`;

function patchAppDelegate(input) {
  const source = input.replace(/\r\n/g, '\n');
  if (source.includes(sceneStart)) return source;
  if (!source.includes(expoStart)) throw new Error('Review the shared CarPlay root against the current Expo AppDelegate.');
  return 'internal import JokoCarPlay\ninternal import JokoShortcuts\n' + source.replace(expoStart, sceneStart);
}

function sceneManifest(plist) {
  const manifest = plist.UIApplicationSceneManifest ?? {};
  const configurations = manifest.UISceneConfigurations ?? {};
  return {
    ...plist,
    UIBackgroundModes: [...new Set([...(plist.UIBackgroundModes ?? []), 'audio'])],
    UIApplicationSceneManifest: {
      ...manifest, UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: { ...configurations,
        UIWindowSceneSessionRoleApplication: [{ UISceneConfigurationName: 'Joko', UISceneClassName: 'UIWindowScene',
          UISceneDelegateClassName: 'JokoCarPlayPhoneSceneDelegate' }],
        CPTemplateApplicationSceneSessionRoleApplication: [{ UISceneConfigurationName: 'Joko CarPlay', UISceneClassName: 'CPTemplateApplicationScene',
          UISceneDelegateClassName: 'JokoCarPlaySceneDelegate' }]
      }
    }
  };
}

module.exports = function withCarPlay(config, { enabled = false } = {}) {
  if (!enabled) return config;
  config = withAppDelegate(config, result => {
    result.modResults.contents = patchAppDelegate(result.modResults.contents);
    return result;
  });
  config = withEntitlementsPlist(config, result => {
    result.modResults['com.apple.developer.carplay-voice-based-conversation'] = true;
    return result;
  });
  return withInfoPlist(config, result => {
    result.modResults = sceneManifest(result.modResults);
    return result;
  });
};
module.exports.patchAppDelegate = patchAppDelegate;
module.exports.sceneManifest = sceneManifest;
