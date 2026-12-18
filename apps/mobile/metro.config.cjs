const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

config.transformer.babelTransformerPath = require.resolve("./svg-string-transformer.cjs");
config.resolver.assetExts = config.resolver.assetExts.filter((extension) => extension !== "svg");
config.resolver.assetExts = [...new Set([...config.resolver.assetExts, 'lsruntime', 'wasm', 'lsnotice'])];
config.resolver.sourceExts = [...config.resolver.sourceExts, "svg", "pdfjs", "modeljs", "richjs", "drawiojs", "connjs", "terminaljs"];

module.exports = config;
