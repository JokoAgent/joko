const { promises: fs } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { withAndroidManifest, withDangerousMod, withXcodeProject, IOSConfig } = require("expo/config-plugins");
const sharp = require("sharp");

const expoRequire = createRequire(require.resolve("expo/package.json"));
const prebuildRoot = path.dirname(expoRequire.resolve("@expo/prebuild-config/package.json"));
const { setIconAsync: setAndroidIconAsync } = require(path.join(
  prebuildRoot,
  "build/plugins/icons/withAndroidIcons.js"
));
const { setIconsAsync: setIosIconsAsync } = require(path.join(
  prebuildRoot,
  "build/plugins/icons/withIosIcons.js"
));

const lightOutput = "icon-light.png";
const darkOutput = "icon-dark.png";
const alternates = {
  JokoNight: { source: "icon", fixedDark: true },
  JokoCompact: { source: "icon", size: 768 },
  JokoPortrait: { source: "avatar" }
};

function setJokoAlternateIconNames(project) {
  const target = project.pbxNativeTargetSection()[project.getFirstTarget().uuid];
  const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
  const configs = project.pbxXCBuildConfigurationSection();
  for (const { value } of list.buildConfigurations) {
    configs[value].buildSettings.ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = `"${Object.keys(alternates).join(" ")}"`;
  }
}

async function writeJokoAlternateIcons(projectRoot, catalog) {
  const root = path.resolve(projectRoot, "../../packages/brand-assets/src");
  for (const [name, { source, fixedDark, size = 1024 }] of Object.entries(alternates)) {
    const directory = path.join(catalog, name + ".appiconset");
    await fs.mkdir(directory, { recursive: true });
    const images = [];
    for (const variant of fixedDark ? ["light"] : ["light", "dark"]) {
      const dark = fixedDark || variant === "dark";
      const file = path.join(root, source + (dark ? "-dark.svg" : "-light.svg"));
      const background = dark ? "#0d0d0d" : "#f2f2f2";
      const margin = (1024 - size) / 2;
      const filename = variant + ".png";
      await sharp(await fs.readFile(file), { density: 192 })
        .resize(size, size, { fit: "contain", position: source === "avatar" ? "south" : "centre", background })
        .extend({ top: margin, bottom: margin, left: margin, right: margin, background })
        .flatten({ background }).png().toFile(path.join(directory, filename));
      images.push({ idiom: "universal", platform: "ios", size: "1024x1024", filename,
        ...(variant === "dark" && { appearances: [{ appearance: "luminosity", value: "dark" }] }) });
    }
    const contents = { images, info: { version: 1, author: "xcode" } };
    await fs.writeFile(path.join(directory, "Contents.json"), JSON.stringify(contents, null, 2) + "\n");
  }
}

/**
 * Expo's native icon pipeline accepts raster input only. Keep SVG as the sole
 * checked-in source and materialize its transient platform input outside the
 * workspace. Expo then owns the Android/iOS platform icon catalogs.
 */
function withJokoNativeBrand(config) {
  config = withAndroidManifest(config, (modConfig) => {
    const application = modConfig.modResults.manifest.application?.[0];
    if (!application?.$) throw new Error("Joko native branding could not find the Android application manifest.");
    application.$["android:icon"] = "@mipmap/ic_launcher";
    application.$["android:roundIcon"] = "@mipmap/ic_launcher";
    return modConfig;
  });
  config = withDangerousMod(config, ["android", async (modConfig) => {
    if (!modConfig.modRequest.introspect) {
      await withTemporaryJokoNativeBrandAsync(modConfig.modRequest.projectRoot, (generated) =>
        setAndroidIconAsync(modConfig.modRequest.projectRoot, {
          icon: generated.light,
          foregroundImage: null,
          backgroundColor: null,
          backgroundImage: null,
          monochromeImage: null,
          isAdaptive: false
        }));
    }
    return modConfig;
  }]);
  config = withXcodeProject(config, mod => {
    setJokoAlternateIconNames(mod.modResults);
    return mod;
  });
  return withDangerousMod(config, ["ios", async (modConfig) => {
    if (!modConfig.modRequest.introspect) {
      await withTemporaryJokoNativeBrandAsync(modConfig.modRequest.projectRoot, (generated) =>
        setIosIconsAsync({
          ...modConfig,
          ios: { ...modConfig.ios, icon: { light: generated.light, dark: generated.dark } }
        }, modConfig.modRequest.projectRoot));
      const { projectRoot, platformProjectRoot } = modConfig.modRequest;
      await writeJokoAlternateIcons(projectRoot, path.join(platformProjectRoot,
        IOSConfig.XcodeUtils.getProjectName(projectRoot), "Images.xcassets"));
    }
    return modConfig;
  }]);
}

async function withTemporaryJokoNativeBrandAsync(projectRoot, consume) {
  const outputRoot = await fs.mkdtemp(path.join(tmpdir(), "joko-native-brand-"));
  try {
    const generated = await generateJokoNativeBrandAsync(projectRoot, outputRoot);
    return await consume(generated);
  } finally {
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
}

async function generateJokoNativeBrandAsync(projectRoot, outputRoot) {
  if (!outputRoot) throw new Error("Native brand generation requires an explicit temporary output directory.");
  await generate(projectRoot, outputRoot);
  return {
    light: path.resolve(outputRoot, lightOutput),
    dark: path.resolve(outputRoot, darkOutput)
  };
}

async function generate(projectRoot, outputRoot) {
  const sourceRoot = path.resolve(projectRoot, "../../packages/brand-assets/src");
  const outputDirectory = path.resolve(outputRoot);
  await fs.mkdir(outputDirectory, { recursive: true });
  await Promise.all([
    render(path.join(sourceRoot, "icon-light.svg"), path.join(outputDirectory, "icon-light.png")),
    render(path.join(sourceRoot, "icon-dark.svg"), path.join(outputDirectory, "icon-dark.png"))
  ]);
}

async function render(source, output) {
  const svg = await fs.readFile(source);
  const png = await sharp(svg, { density: 192 })
    .resize(1024, 1024, { fit: "contain" })
    .png({ compressionLevel: 9 })
    .toBuffer();
  await fs.writeFile(output, png);
}

module.exports = withJokoNativeBrand;
module.exports.generateJokoNativeBrandAsync = generateJokoNativeBrandAsync;
module.exports.writeJokoAlternateIcons = writeJokoAlternateIcons;
module.exports.setJokoAlternateIconNames = setJokoAlternateIconNames;
module.exports.nativeBrandFileNames = Object.freeze({ lightOutput, darkOutput });
