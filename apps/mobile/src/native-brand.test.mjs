import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const sharp = require("sharp");
const {
  generateJokoNativeBrandAsync, writeJokoAlternateIcons, setJokoAlternateIconNames,
  nativeBrandFileNames
} = require("../with-joko-native-brand.cjs");
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("native brand packaging adapter", () => {
  it("packages opaque iOS alternates only for the application target and retains the primary icon", async () => {
    const catalog = await mkdtemp(path.join(tmpdir(), "joko-alternate-icons-"));
    temporaryDirectories.push(catalog);
    const configs = Object.fromEntries(["debug", "release", "widgets"].map(key =>
      [key, { buildSettings: { ASSETCATALOG_COMPILER_APPICON_NAME: key === "widgets" ? "Widgets" : "AppIcon" } }]));
    setJokoAlternateIconNames({
      getFirstTarget: () => ({ uuid: "app" }),
      pbxNativeTargetSection: () => ({ app: { buildConfigurationList: "primary" } }),
      pbxXCConfigurationList: () => ({ primary: { buildConfigurations: [{ value: "debug" }, { value: "release" }] } }),
      pbxXCBuildConfigurationSection: () => configs
    });
    for (const key of ["debug", "release"]) expect(configs[key].buildSettings).toEqual({
      ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
      ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES: '"JokoNight JokoCompact JokoPortrait"'
    });
    expect(configs.widgets.buildSettings).toEqual({ ASSETCATALOG_COMPILER_APPICON_NAME: "Widgets" });
    await writeJokoAlternateIcons(path.resolve(import.meta.dirname, ".."), catalog);
    const outputs = new Set();
    for (const name of ["JokoNight", "JokoCompact", "JokoPortrait"]) {
      const dir = path.join(catalog, name + ".appiconset");
      const { images } = JSON.parse(await readFile(path.join(dir, "Contents.json"), "utf8"));
      expect(images.map(image => image.filename)).toEqual(name === "JokoNight" ? ["light.png"] : ["light.png", "dark.png"]);
      expect(images[0]).not.toHaveProperty("appearances");
      if (images.length > 1) expect(images[1].appearances).toEqual([{ appearance: "luminosity", value: "dark" }]);
      for (const image of images) {
        const png = await readFile(path.join(dir, image.filename));
        expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1024, height: 1024, hasAlpha: false });
        outputs.add(png.toString("base64"));
      }
    }
    expect(outputs.size).toBe(5);
  });

  it("keeps mobile brand derivatives out of the checked-in source layout", () => {
    const projectRoot = path.resolve(import.meta.dirname, "..");
    for (const fileName of Object.values(nativeBrandFileNames)) {
      expect(existsSync(path.join(projectRoot, "assets", fileName))).toBe(false);
      expect(existsSync(path.join(projectRoot, "scripts", fileName))).toBe(false);
    }
    expect(existsSync(path.join(projectRoot, ".expo", "joko-native-brand"))).toBe(false);
  });

  it("derives both platform inputs from canonical SVGs outside the source tree", async () => {
    const outputRoot = await mkdtemp(path.join(tmpdir(), "joko-native-brand-"));
    temporaryDirectories.push(outputRoot);
    const projectRoot = path.resolve(import.meta.dirname, "..");
    const output = await generateJokoNativeBrandAsync(projectRoot, outputRoot);

    expect(path.relative(outputRoot, output.light).startsWith("..")).toBe(false);
    expect(path.relative(outputRoot, output.dark).startsWith("..")).toBe(false);
    expect(path.basename(output.light)).toBe(nativeBrandFileNames.lightOutput);
    expect(path.basename(output.dark)).toBe(nativeBrandFileNames.darkOutput);

    const [lightMetadata, darkMetadata, lightBytes, darkBytes] = await Promise.all([
      sharp(output.light).metadata(),
      sharp(output.dark).metadata(),
      readFile(output.light),
      readFile(output.dark)
    ]);
    expect(lightMetadata).toMatchObject({ format: "png", width: 1024, height: 1024 });
    expect(darkMetadata).toMatchObject({ format: "png", width: 1024, height: 1024 });
    expect(lightBytes.equals(darkBytes)).toBe(false);
  });
});
