import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ExtensionCatalogEntrySchema,
  ExtensionCatalogSource,
  ExtensionInstallState,
  ExtensionLibraryDescriptorSchema,
  ExtensionMainViewDescriptorSchema,
  ExtensionMainViewIcon,
  ExtensionMainViewSurfaceSchema,
  ExtensionOwnerSchema,
  ExtensionPermissionDescriptorSchema,
  ExtensionResourceOwnerSchema,
  ExtensionSetupDescriptorSchema,
  ExtensionSetupFieldDescriptorSchema,
  ExtensionSetupFieldKind,
  ExtensionSetupState,
  ExtensionToolDescriptorSchema,
  ExtensionCommandDescriptorSchema,
  RevisionSchema,
  type ExtensionCatalogEntry
} from "@joko/contracts";
import { describe, expect, it } from "vitest";
import {
  collectMobileExtensionCatalog,
  allowMobileExtensionMainViewNavigation,
  assertMobileExtensionMainViewSurface,
  filterMobileExtensions,
  mobileExtensionKey,
  mobileExtensionMainViewReady,
  projectMobileExtension,
  projectMobileExtensionMainViewSurface,
  sameMobileExtensionMainViewSurface,
  type MobileExtensionCatalogPage
} from "./mobile-extensions";

describe("mobile Extension catalog projection", () => {
  it("keeps host order display-only and ignores invalid ranking hints", () => {
    const input = fixture(1);
    const original = projectMobileExtension(input);
    input.addedAt = { $typeName: "google.protobuf.Timestamp", seconds: 1_800_000_000n, nanos: 432_000_000 };
    input.recentIndex = 0;
    const projected = projectMobileExtension(input);
    expect(projected).toMatchObject({ recentIndex: 0, addedAt: 1_800_000_000_432 });
    expect(mobileExtensionKey(projected)).toBe(mobileExtensionKey(original));
    input.recentIndex = 100;
    input.addedAt.seconds = -1n;
    expect(projectMobileExtension(input)).toEqual(original);
  });

  it("searches the original category and omits oversized or foreign artwork without losing the plugin", () => {
    const icon = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQYlWNQCu34jw8zjAwFAGmXf4FXBlnTAAAAAElFTkSuQmCC";
    const input = fixture(1);
    input.marketCategory = "Developer tools";
    input.iconPng = Uint8Array.from(Buffer.from(icon, "base64"));
    const item = projectMobileExtension(input);
    expect(item.iconUrl).toBe("data:image/png;base64," + icon);
    expect(filterMobileExtensions([item], "DEVELOPER")).toEqual([item]);
    input.iconPng = new Uint8Array(13_000);
    expect(projectMobileExtension(input).iconUrl).toBeUndefined();
    input.iconPng = new TextEncoder().encode("<svg onload='alert(1)'/>");
    expect(projectMobileExtension(input).iconUrl).toBeUndefined();
  });

  it("projects the current installed descriptor and searchable detail without executable material", () => {
    const extension = projectMobileExtension(fixture(1));

    expect(extension).toMatchObject({
      extensionId: "extension_00000000000000000000000000000001",
      revision: 1n,
      owner: { kind: "resource", resourceId: "resource-1", resourceRevision: 3n },
      source: "local",
      installed: true,
      installState: "updateAvailable",
      name: "Review Mail",
      version: "1.4.0",
      author: "Joko Labs",
      enabled: true,
      sidebarSupported: true,
      sidebarVisible: true,
      mainView: { title: "Mail", icon: "layout" },
      library: { schemaVersion: 1 },
      setup: { state: "ready", revision: 0n },
      useSupported: true,
      updateAvailable: true
    });
    expect(extension.tools).toEqual([{ name: "search", description: "Search mail", requiresPermission: true }]);
    expect(extension.permissions).toEqual([expect.objectContaining({ permissionId: "mail.read", granted: true })]);
    expect(extension.commands).toEqual([{ name: "review", description: "Review mail", sessionId: "" }]);
    expect(filterMobileExtensions([extension], "joko labs")).toEqual([extension]);
    expect(filterMobileExtensions([extension], "calendar")).toEqual([]);
  });

  it.each([
    ["unknown install state", (value: ExtensionCatalogEntry) => { value.installState = 99 as ExtensionInstallState; }],
    ["missing owner", (value: ExtensionCatalogEntry) => { value.owner = undefined; }],
    ["duplicate tools", (value: ExtensionCatalogEntry) => { value.tools.push(value.tools[0]!); }],
    ["unknown setup field", (value: ExtensionCatalogEntry) => { value.setup!.fields[0]!.kind = 99 as ExtensionSetupFieldKind; }],
    ["active setup without attempt", (value: ExtensionCatalogEntry) => {
      value.setup!.state = ExtensionSetupState.IN_PROGRESS;
      value.setup!.revision = create(RevisionSchema, { value: 1n });
    }],
    ["secret setup choices", (value: ExtensionCatalogEntry) => {
      value.setup!.fields[0]!.kind = ExtensionSetupFieldKind.SECRET;
    }],
    ["inconsistent main view", (value: ExtensionCatalogEntry) => { value.sidebarSupported = false; }],
    ["unknown Library schema", (value: ExtensionCatalogEntry) => { value.library!.schemaVersion = 2; }]
  ])("rejects %s", (_name, mutate) => {
    const value = fixture(1);
    mutate(value);
    expect(() => projectMobileExtension(value)).toThrow(/invalid Extension/u);
  });

  it("binds the visible row key to revision, owner, control state, and exact setup attempt", () => {
    const first = projectMobileExtension(fixture(1));
    const changed = projectMobileExtension(fixture(1));
    changed.owner.kind === "resource" && Object.assign(changed.owner, { resourceRevision: 4n });
    const setupChanged = projectMobileExtension(fixture(1));
    Object.assign(setupChanged.setup, { revision: 1n, state: "inProgress", attemptId: "attempt-1" });
    Object.assign(setupChanged.setup.fields[0]!, { configured: false });

    expect(mobileExtensionKey(first)).not.toBe(mobileExtensionKey(changed));
    expect(mobileExtensionKey(first)).not.toBe(mobileExtensionKey(setupChanged));
  });
});

describe("mobile Extension main-view authority", () => {
  it("projects an opaque surface, binds it to the exact Resource generation, and fences navigation", () => {
    const extension = projectMobileExtension(fixture(1));
    const surface = projectMobileExtensionMainViewSurface(mainViewSurface(), "https://node.example");

    expect(mobileExtensionMainViewReady(extension)).toBe(true);
    expect(surface).toMatchObject({
      surfaceId: "extension_surface_11111111111111111111111111111111",
      extensionId: extension.extensionId,
      owner: extension.owner,
      backendId: "backend-1",
      backendRevision: 7n,
      backendGeneration: 9,
      url: expect.stringMatching(/^https:\/\/node\.example\/v1\/extensions\/main-views\//u),
      title: "Mail",
      icon: "layout"
    });
    expect(() => assertMobileExtensionMainViewSurface(extension, surface, 1_900_000_000_000)).not.toThrow();
    expect(sameMobileExtensionMainViewSurface(surface, { ...surface })).toBe(true);
    expect(allowMobileExtensionMainViewNavigation(surface, surface.url)).toBe(true);
    expect(allowMobileExtensionMainViewNavigation(surface, surface.url.replace("index.html", "assets/app.js#ready"))).toBe(true);
    expect(allowMobileExtensionMainViewNavigation(surface, `${surface.url}?debug=1`)).toBe(false);
    expect(allowMobileExtensionMainViewNavigation(surface, "https://other.example/index.html")).toBe(false);
    expect(allowMobileExtensionMainViewNavigation(surface, "joko://task/session")).toBe(false);
  });

  it("rejects malformed endpoints, mismatched owners, expired leases, and non-ready Extensions", () => {
    const extension = projectMobileExtension(fixture(1));
    const malformed = mainViewSurface();
    malformed.endpoint = "/v1/extensions/main-views/not-a-surface/token/index.html";
    expect(() => projectMobileExtensionMainViewSurface(malformed, "https://node.example")).toThrow(/main-view surface/u);

    const surface = projectMobileExtensionMainViewSurface(mainViewSurface(), "https://node.example");
    expect(() => assertMobileExtensionMainViewSurface({ ...extension, enabled: false }, surface, 1_900_000_000_000))
      .toThrow(/Resource authority/u);
    expect(() => assertMobileExtensionMainViewSurface(extension, { ...surface,
      owner: { ...surface.owner, resourceRevision: 99n } }, 1_900_000_000_000)).toThrow(/Resource authority/u);
    expect(() => assertMobileExtensionMainViewSurface(extension, surface, surface.expiresAt)).toThrow(/Resource authority/u);
  });
});

describe("mobile Extension catalog pagination", () => {
  it("restarts the complete read once after revision drift", async () => {
    const controller = new AbortController();
    const requests: string[] = [];
    let call = 0;
    const catalog = await collectMobileExtensionCatalog(async (pageToken) => {
      requests.push(pageToken);
      call += 1;
      const secondPage = pageToken === "next";
      const retry = call > 2;
      return page(secondPage ? fixture(2, "Archive Mail") : fixture(1), {
        revision: retry ? 9n : secondPage ? 8n : 7n,
        nextPageToken: secondPage ? "" : "next",
        totalSize: 2
      });
    }, controller.signal);

    expect(requests).toEqual(["", "next", "", "next"]);
    expect(catalog.revision).toBe(9n);
    expect(catalog.extensions.map((extension) => extension.name)).toEqual(["Archive Mail", "Review Mail"]);
  });

  it("accepts the authoritative empty revision-zero catalog", async () => {
    const catalog = await collectMobileExtensionCatalog(async () => ({
      revision: 0n,
      recoveredFromCorruption: false,
      extensions: [],
      nextPageToken: "",
      totalSize: 0
    }), new AbortController().signal);

    expect(catalog).toEqual({ revision: 0n, recoveredFromCorruption: false, extensions: [] });
  });

  it("collects an installed package and an available package only in the unfiltered catalog", async () => {
    const available = create(ExtensionCatalogEntrySchema, { ...fixture(2, "Calendar"),
      source: ExtensionCatalogSource.MARKET, installed: false, installState: ExtensionInstallState.AVAILABLE,
      enabled: false, sidebarVisible: false, useSupported: false,
      owner: create(ExtensionOwnerSchema, { kind: { case: "source", value: {
        sourceId: `extension_source_${"a".repeat(32)}`, sourceRevision: { value: 1n },
        entryId: `extension_source_entry_${"b".repeat(32)}`, contentRevision: `sha256:${"c".repeat(64)}`
      } } }),
      setup: create(ExtensionSetupDescriptorSchema, { state: ExtensionSetupState.NOT_REQUIRED, revision: { value: 0n } })
    });
    const readPage = async () => ({ revision: 3n, recoveredFromCorruption: false, extensions: [fixture(1), available], nextPageToken: "", totalSize: 2 });
    const signal = new AbortController().signal;
    await expect(collectMobileExtensionCatalog(readPage, signal, "all")).resolves.toMatchObject({ extensions: [
      { name: "Calendar", installed: false, owner: { kind: "source" } }, { name: "Review Mail", installed: true }
    ] });
    await expect(collectMobileExtensionCatalog(readPage, signal)).rejects.toThrow(/installed Extension catalog entry/u);
  });

  it("rejects duplicate identities, cyclic tokens, and inconsistent totals", async () => {
    await expect(collectMobileExtensionCatalog(async () => ({
      revision: 3n,
      recoveredFromCorruption: false,
      extensions: [fixture(1), fixture(1)],
      nextPageToken: "",
      totalSize: 2
    }), new AbortController().signal)).rejects.toThrow(/duplicate Extension catalog entry/u);

    await expect(collectMobileExtensionCatalog(async (pageToken) => pageToken === ""
      ? page(fixture(1), { revision: 3n, nextPageToken: "next", totalSize: 2 })
      : page(fixture(2), { revision: 3n, nextPageToken: "next", totalSize: 2 }),
    new AbortController().signal)).rejects.toThrow(/page cycle/u);

    await expect(collectMobileExtensionCatalog(async () => page(fixture(1), {
      revision: 3n,
      nextPageToken: "",
      totalSize: 2
    }), new AbortController().signal)).rejects.toThrow(/completeness/u);
  });
});

function page(extension: ExtensionCatalogEntry, input: {
  readonly revision: bigint;
  readonly nextPageToken: string;
  readonly totalSize: number;
}): MobileExtensionCatalogPage {
  return {
    revision: input.revision,
    recoveredFromCorruption: false,
    extensions: [extension],
    nextPageToken: input.nextPageToken,
    totalSize: input.totalSize
  };
}

function fixture(index: number, name = "Review Mail"): ExtensionCatalogEntry {
  return create(ExtensionCatalogEntrySchema, {
    extensionId: `extension_${index.toString(16).padStart(32, "0")}`,
    revision: create(RevisionSchema, { value: BigInt(index) }),
    owner: create(ExtensionOwnerSchema, {
      kind: {
        case: "resource",
        value: create(ExtensionResourceOwnerSchema, {
          resourceId: `resource-${index}`,
          discoveredRevision: `sha256:${index.toString(16).padStart(64, "0")}`,
          resourceVersion: create(RevisionSchema, { value: 3n })
        })
      }
    }),
    source: ExtensionCatalogSource.LOCAL,
    installed: true,
    installState: ExtensionInstallState.UPDATE_AVAILABLE,
    name,
    version: "1.4.0",
    author: "Joko Labs",
    description: "Review messages that need attention.",
    enabled: true,
    sidebarSupported: true,
    sidebarVisible: true,
    mainView: create(ExtensionMainViewDescriptorSchema, { title: "Mail", icon: ExtensionMainViewIcon.LAYOUT }),
    library: create(ExtensionLibraryDescriptorSchema, { schemaVersion: 1 }),
    tools: [create(ExtensionToolDescriptorSchema, {
      name: "search",
      description: "Search mail",
      requiresPermission: true
    })],
    permissions: [create(ExtensionPermissionDescriptorSchema, {
      permissionId: "mail.read",
      label: "Read mail",
      description: "Reads selected mail.",
      required: true,
      granted: true
    })],
    commands: [create(ExtensionCommandDescriptorSchema, {
      name: "review",
      description: "Review mail",
      sessionId: ""
    })],
    setup: create(ExtensionSetupDescriptorSchema, {
      state: ExtensionSetupState.READY,
      revision: create(RevisionSchema, { value: 0n }),
      fields: [create(ExtensionSetupFieldDescriptorSchema, {
        fieldId: "region",
        label: "Region",
        description: "Mail region",
        kind: ExtensionSetupFieldKind.TEXT,
        required: true,
        configured: true,
        options: ["east", "west"]
      })]
    }),
    useSupported: true
  });
}

function mainViewSurface() {
  const surfaceId = "extension_surface_11111111111111111111111111111111";
  return create(ExtensionMainViewSurfaceSchema, {
    surfaceId,
    extensionId: "extension_00000000000000000000000000000001",
    owner: create(ExtensionResourceOwnerSchema, {
      resourceId: "resource-1",
      discoveredRevision: `sha256:${"1".padStart(64, "0")}`,
      resourceVersion: create(RevisionSchema, { value: 3n })
    }),
    endpoint: `/v1/extensions/main-views/${surfaceId}/${"a".repeat(64)}/index.html`,
    title: "Mail",
    icon: ExtensionMainViewIcon.LAYOUT,
    expiresAt: create(TimestampSchema, { seconds: 2_000_000_000n }),
    backendId: "backend-1",
    backendRevision: create(RevisionSchema, { value: 7n }),
    backendGeneration: 9n
  });
}
