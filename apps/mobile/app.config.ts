import type { ConfigContext, ExpoConfig } from "expo/config";

export const JOKO_MOBILE_UPDATE_FEED_ENV = "JOKO_MOBILE_UPDATE_FEED_URL";
export const JOKO_MOBILE_OTA_ENV = "JOKO_MOBILE_OTA_URL";
export const JOKO_MOBILE_BETA_ENV = "JOKO_MOBILE_BETA_UPDATES";
export const JOKO_ANDROID_GOOGLE_SERVICES_FILE_ENV = "JOKO_ANDROID_GOOGLE_SERVICES_FILE";
const notificationPermission = "android.permission.POST_NOTIFICATIONS";

export interface MobileUpdateBuildConfiguration {
  readonly releaseFeedUrl: string | null;
  readonly otaUrl: string | null;
  readonly betaEnabled: boolean;
}

export function resolveMobileUpdateBuildConfiguration(
  environment: Readonly<Record<string, string | undefined>>
): MobileUpdateBuildConfiguration {
  const releaseFeedUrl = optionalPublicHttpsUrl(environment[JOKO_MOBILE_UPDATE_FEED_ENV], JOKO_MOBILE_UPDATE_FEED_ENV);
  const otaUrl = optionalPublicHttpsUrl(environment[JOKO_MOBILE_OTA_ENV], JOKO_MOBILE_OTA_ENV);
  const betaValue = environment[JOKO_MOBILE_BETA_ENV]?.trim();
  if (betaValue !== undefined && betaValue !== "" && betaValue !== "0" && betaValue !== "1") {
    throw new Error(`${JOKO_MOBILE_BETA_ENV} must be 0, 1, or unset.`);
  }
  const betaEnabled = betaValue === "1";
  if (betaEnabled && releaseFeedUrl === null && otaUrl === null) {
    throw new Error(`${JOKO_MOBILE_BETA_ENV}=1 requires a configured Joko mobile update authority.`);
  }
  return Object.freeze({ releaseFeedUrl, otaUrl, betaEnabled });
}

export default function mobileExpoConfig({ config }: ConfigContext): ExpoConfig {
  const update = resolveMobileUpdateBuildConfiguration(process.env);
  const googleServicesFile = process.env[JOKO_ANDROID_GOOGLE_SERVICES_FILE_ENV]?.trim() || config.android?.googleServicesFile;
  const name = config.name ?? "Joko";
  const slug = config.slug ?? "joko";
  const optionalPlugins: NonNullable<ExpoConfig["plugins"]> = [
    ...(process.env.JOKO_MOBILE_CARPLAY === "1" ? [["./plugins/with-carplay.cjs", { enabled: true }] as [string, { enabled: boolean }]] : []),
    ...(process.env.JOKO_MOBILE_WATCH === "1" ? [["./plugins/with-watch-voice.cjs", { enabled: true }] as [string, { enabled: boolean }]] : []),
  ];
  return {
    ...config,
    name,
    slug,
    ...(optionalPlugins.length > 0 ? { plugins: [...(config.plugins ?? []), ...optionalPlugins] as ExpoConfig["plugins"] } : {}),
    android: {
      ...config.android,
      ...(googleServicesFile === undefined ? {} : { googleServicesFile }),
      blockedPermissions: [...new Set([
        ...(config.android?.blockedPermissions ?? []).filter(permission => permission !== notificationPermission),
        ...(googleServicesFile ? [] : [notificationPermission])
      ])],
      permissions: [...new Set([
        ...(config.android?.permissions ?? []).filter(permission => permission !== notificationPermission),
        ...(update.releaseFeedUrl === null ? [] : ["android.permission.REQUEST_INSTALL_PACKAGES"]),
        ...(googleServicesFile ? [notificationPermission] : [])
      ])]
    },
    runtimeVersion: { policy: "fingerprint" },
    updates: {
      enabled: update.otaUrl !== null,
      checkAutomatically: "NEVER",
      fallbackToCacheTimeout: 0,
      requestHeaders: { "expo-channel-name": "stable" },
      ...(update.otaUrl === null ? {} : { url: update.otaUrl })
    },
    extra: {
      ...config.extra,
      jokoAndroidPushConfigured: Boolean(googleServicesFile),
      jokoMobileUpdate: {
        version: 1,
        releaseFeedUrl: update.releaseFeedUrl ?? "",
        otaEnabled: update.otaUrl !== null,
        betaEnabled: update.betaEnabled
      }
    }
  };
}

function optionalPublicHttpsUrl(value: string | undefined, name: string): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  let url: URL;
  try { url = new URL(candidate); }
  catch { throw new Error(`${name} must be an absolute HTTPS URL.`); }
  if (url.protocol !== "https:" || !publicDnsHostname(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be a public HTTPS URL without credentials, query, or fragment.`);
  }
  return url.href;
}

function publicDnsHostname(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return value.includes(".") && !value.startsWith("[") && !/^\d+(?:\.\d+){3}$/u.test(value)
    && ![".local", ".localhost", ".internal", ".invalid", ".test", ".example", ".home.arpa"]
      .some((suffix) => value === suffix.slice(1) || value.endsWith(suffix));
}
