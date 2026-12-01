import type { CuratedLocalModel } from "./types.js";
import { localCatalogRegistry, type LocalCatalogPresentation } from "./local-catalog-registry.js";
export type { LocalCatalogPresentation } from "./local-catalog-registry.js";

const GIB = 1024 ** 3;

export function localCatalogFeaturedIds(settings?: LocalCatalogPresentation): readonly string[] {
  return localCatalogRegistry(settings).featuredIds;
}

function isAppleSilicon(platform: NodeJS.Platform, arch: string): boolean {
  return platform === "darwin" && arch === "arm64";
}

export function curatedModelsForHost(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly totalMemoryBytes: number;
}, settings?: LocalCatalogPresentation): readonly CuratedLocalModel[] {
  const apple = isAppleSilicon(input.platform, input.arch);
  const memoryGb = Math.max(0, Math.floor(input.totalMemoryBytes / GIB));
  return localCatalogRegistry(settings).models
    .flatMap((model) => {
      const variants = model.variants.filter(variant => variant.appleSiliconOnly !== true || apple);
      const variant = variants.find(value => memoryGb >= value.minUnifiedMemoryGb)
        ?? [...variants].sort((left, right) => left.minUnifiedMemoryGb - right.minUnifiedMemoryGb)[0];
      return variant === undefined ? [] : [{
        id: model.id,
        displayName: model.name,
        aliases: model.aliases,
        descriptions: model.descriptions,
        libraryName: variant.libraryName, sizeBytes: variant.sizeBytes, minimumMemoryGb: variant.minUnifiedMemoryGb,
        appleSiliconOnly: variant.appleSiliconOnly === true
      }];
    })
    .sort((left, right) => {
      const leftFits = memoryGb >= left.minimumMemoryGb ? 0 : 1;
      const rightFits = memoryGb >= right.minimumMemoryGb ? 0 : 1;
      return leftFits - rightFits || left.minimumMemoryGb - right.minimumMemoryGb || left.displayName.localeCompare(right.displayName, "en");
    });
}

export function recommendedModelsForHost(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly totalMemoryBytes: number;
}, settings?: LocalCatalogPresentation): readonly CuratedLocalModel[] {
  const memoryGb = Math.max(0, Math.floor(input.totalMemoryBytes / GIB));
  const catalog = curatedModelsForHost(input, settings);
  const fitting = catalog.filter((model) => memoryGb >= model.minimumMemoryGb);
  return localCatalogFeaturedIds(settings).flatMap((id) => fitting.find((model) => model.id === id) ?? []).slice(0, 2);
}

export function modelPreflight(input: {
  readonly model: Pick<CuratedLocalModel, "sizeBytes" | "minimumMemoryGb" | "appleSiliconOnly">;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly totalMemoryBytes?: number;
  readonly freeDiskBytes?: number;
}) {
  const requiredDiskBytes = Math.ceil(input.model.sizeBytes * 1.15 + 2 * GIB);
  const totalMemoryGb = input.totalMemoryBytes === undefined ? undefined : input.totalMemoryBytes / GIB;
  const memory = totalMemoryGb === undefined
    ? "unknown" as const
    : totalMemoryGb >= input.model.minimumMemoryGb
      ? "sufficient" as const
      : "constrained" as const;
  const disk = input.freeDiskBytes === undefined
    ? "unknown" as const
    : input.freeDiskBytes >= requiredDiskBytes
      ? "sufficient" as const
      : "insufficient" as const;
  const platformAllowed = input.model.appleSiliconOnly !== true || isAppleSilicon(input.platform, input.arch);
  return {
    allowed: platformAllowed && disk !== "insufficient",
    memory,
    disk,
    requiredDiskBytes,
    ...(!platformAllowed
      ? { publicErrorCode: "UNSUPPORTED_PLATFORM" as const }
      : disk === "insufficient"
        ? { publicErrorCode: "DISK_SPACE_LOW" as const }
        : {})
  };
}
