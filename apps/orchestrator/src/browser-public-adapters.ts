import { readPublicSearchInput, readPublicSearchResponse, type PublicSearchRequest } from "./browser-public-recipe.js";

export interface PublicBrowserAdapterRecipe {
  readonly id: string;
  readonly description: string;
  readonly access: "read";
  readonly match: readonly string[];
  readonly inputs: Readonly<Record<string, {
    readonly required?: boolean;
    readonly type?: string;
    readonly default?: string | number | boolean;
    readonly description?: string;
  }>>;
  readonly steps: readonly [];
}

export interface PublicBrowserAdapterDefinition {
  readonly recipe: PublicBrowserAdapterRecipe;
  readonly prepare: (input: Readonly<Record<string, unknown>>) => PublicSearchRequest;
  readonly execute: (request: PublicSearchRequest, fetcher: typeof fetch, signal?: AbortSignal) => Promise<unknown>;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function textValue(value: unknown, maxLength = 2_048): string {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readOptionalLimitInput(
  input: Readonly<Record<string, unknown>>,
  defaultLimit: number,
  maximumLimit: number
): number {
  if (Object.keys(input).some(key => key !== "limit")) {
    throw new Error("Unknown public feed input.");
  }
  const raw = input["limit"];
  const limit = raw === undefined || raw === null
    ? defaultLimit
    : typeof raw === "number" || (typeof raw === "string" && /^[0-9]+$/u.test(raw))
      ? Number(raw)
      : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumLimit) {
    throw new Error(`Result limit must be an integer from 1 to ${maximumLimit}.`);
  }
  return limit;
}

function parseJsonObjectResponse(body: string, label: string): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`${label} returned an invalid JSON payload.`);
  }
  const obj = record(parsed);
  if (obj === undefined) throw new Error(`${label} returned an unexpected payload.`);
  return obj;
}

const CRATES_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:crates/search",
    description: "Search Rust crates through the public crates.io API",
    access: "read",
    match: ["crates.io"],
    inputs: {
      query: { required: true, type: "string", description: "Crate search keywords" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 50)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 50);
    return {
      url: `https://crates.io/api/v1/crates?q=${encodeURIComponent(query)}&per_page=${limit}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "crates.io");
    const list = Array.isArray(parsed["crates"]) ? parsed["crates"] : undefined;
    if (list === undefined) throw new Error("crates.io search response is unavailable.");
    return list.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const id = textValue(item?.["id"], 256);
      if (!id) return [];
      return [{
        rank: index + 1,
        id,
        name: textValue(item?.["name"], 256) || id,
        version: textValue(item?.["max_stable_version"] ?? item?.["newest_version"], 128),
        downloads: numberValue(item?.["downloads"]),
        description: textValue(item?.["description"], 1_024),
        url: `https://crates.io/crates/${encodeURIComponent(id)}`
      }];
    });
  }
};

const NPM_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:npm/search",
    description: "Search npm packages through the public npm registry search API",
    access: "read",
    match: ["npmjs.com", "www.npmjs.com", "registry.npmjs.org"],
    inputs: {
      query: { required: true, type: "string", description: "Package search keywords" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 50)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 50);
    return {
      url: `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${limit}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "npm registry");
    const objects = Array.isArray(parsed["objects"]) ? parsed["objects"] : undefined;
    if (objects === undefined) throw new Error("npm registry search response is unavailable.");
    return objects.slice(0, request.limit).flatMap((entry, index) => {
      const pkg = record(record(entry)?.["package"]);
      const name = textValue(pkg?.["name"], 256);
      if (!name) return [];
      const links = record(pkg?.["links"]);
      return [{
        rank: index + 1,
        name,
        version: textValue(pkg?.["version"], 128),
        description: textValue(pkg?.["description"], 1_024),
        url: textValue(links?.["npm"], 512) || `https://www.npmjs.com/package/${encodeURIComponent(name)}`
      }];
    });
  }
};

const WIKIPEDIA_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:wikipedia/search",
    description: "Search English Wikipedia articles through the public MediaWiki API",
    access: "read",
    match: ["wikipedia.org", "en.wikipedia.org"],
    inputs: {
      query: { required: true, type: "string", description: "Article search query" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 25)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 25);
    const params = new URLSearchParams({
      action: "query",
      list: "search",
      srsearch: query,
      srlimit: String(limit),
      format: "json",
      utf8: "1"
    });
    return {
      url: `https://en.wikipedia.org/w/api.php?${params.toString()}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "Wikipedia");
    const queryObj = record(parsed["query"]);
    const rows = Array.isArray(queryObj?.["search"]) ? queryObj["search"] : undefined;
    if (rows === undefined) throw new Error("Wikipedia search response is unavailable.");
    return rows.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const title = textValue(item?.["title"], 512);
      if (!title) return [];
      const rawSnippet = textValue(item?.["snippet"], 1_024);
      let snippet = rawSnippet;
      let prev = "";
      while (snippet !== prev) {
        prev = snippet;
        snippet = snippet.replace(/<[^<>]+>/gu, "");
      }
      return [{
        rank: index + 1,
        title,
        pageId: numberValue(item?.["pageid"]),
        snippet: snippet.replace(/\s+/gu, " ").trim(),
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}`
      }];
    });
  }
};

const HACKERNEWS_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:hackernews/top",
    description: "Read top Hacker News stories through the public Algolia front-page API",
    access: "read",
    match: ["news.ycombinator.com", "hn.algolia.com"],
    inputs: {
      limit: { required: false, type: "int", default: 15, description: "Maximum stories (up to 30)" }
    },
    steps: []
  },
  prepare(input) {
    const limit = readOptionalLimitInput(input, 15, 30);
    return {
      url: `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${limit}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "Hacker News");
    const hits = Array.isArray(parsed["hits"]) ? parsed["hits"] : undefined;
    if (hits === undefined) throw new Error("Hacker News front-page response is unavailable.");
    return hits.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const id = textValue(item?.["objectID"], 64);
      const title = textValue(item?.["title"], 512);
      if (!id || !title) return [];
      return [{
        rank: index + 1,
        id,
        title,
        author: textValue(item?.["author"], 128),
        points: numberValue(item?.["points"]),
        comments: numberValue(item?.["num_comments"]),
        url: textValue(item?.["url"], 2_048) || `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
        discussionUrl: `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`
      }];
    });
  }
};

const COINGECKO_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:coingecko/search",
    description: "Search coins and markets through the public CoinGecko search API",
    access: "read",
    match: ["coingecko.com", "api.coingecko.com"],
    inputs: {
      query: { required: true, type: "string", description: "Coin name or ticker symbol" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 25)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 25);
    return {
      url: `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "CoinGecko");
    const coins = Array.isArray(parsed["coins"]) ? parsed["coins"] : undefined;
    if (coins === undefined) throw new Error("CoinGecko search response is unavailable.");
    return coins.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const id = textValue(item?.["id"], 256);
      const name = textValue(item?.["name"], 256);
      if (!id || !name) return [];
      return [{
        rank: index + 1,
        id,
        name,
        symbol: textValue(item?.["symbol"], 64),
        marketCapRank: numberValue(item?.["market_cap_rank"]),
        url: `https://www.coingecko.com/en/coins/${encodeURIComponent(id)}`
      }];
    });
  }
};

const CROSSREF_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:crossref/search",
    description: "Search bibliographic works through the public Crossref REST API",
    access: "read",
    match: ["api.crossref.org", "crossref.org"],
    inputs: {
      query: { required: true, type: "string", description: "Title, author, or DOI keywords" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 25)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 25);
    return {
      url: `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(query)}&rows=${limit}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "Crossref");
    const message = record(parsed["message"]);
    const items = Array.isArray(message?.["items"]) ? message["items"] : undefined;
    if (items === undefined) throw new Error("Crossref search response is unavailable.");
    return items.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const doi = textValue(item?.["DOI"], 256);
      const titles = Array.isArray(item?.["title"]) ? item["title"] : [];
      const title = textValue(titles[0], 1_024);
      if (!doi && !title) return [];
      const authors = Array.isArray(item?.["author"])
        ? item["author"].slice(0, 12).map(author => {
            const a = record(author);
            return [textValue(a?.["given"], 128), textValue(a?.["family"], 128)].filter(Boolean).join(" ")
              || textValue(a?.["name"], 256);
          }).filter(Boolean).join(", ")
        : "";
      return [{
        rank: index + 1,
        doi,
        title,
        authors,
        publisher: textValue(item?.["publisher"], 256),
        type: textValue(item?.["type"], 128),
        url: textValue(item?.["URL"], 1_024) || (doi ? `https://doi.org/${encodeURIComponent(doi)}` : "")
      }];
    });
  }
};

const OPEN_LIBRARY_ADAPTER: PublicBrowserAdapterDefinition = {
  recipe: {
    id: "opencli:openlibrary/search",
    description: "Search books and editions through the public Open Library API",
    access: "read",
    match: ["openlibrary.org"],
    inputs: {
      query: { required: true, type: "string", description: "Book title, author, or ISBN" },
      limit: { required: false, type: "int", default: 10, description: "Maximum results (up to 25)" }
    },
    steps: []
  },
  prepare(input) {
    const { query, limit } = readPublicSearchInput(input, 10, 25);
    const params = new URLSearchParams({
      q: query,
      limit: String(limit),
      fields: "key,title,author_name,first_publish_year,edition_count,isbn"
    });
    return {
      url: `https://openlibrary.org/search.json?${params.toString()}`,
      limit
    };
  },
  async execute(request, fetcher, signal) {
    const body = await readPublicSearchResponse(request, fetcher, "application/json", signal);
    const parsed = parseJsonObjectResponse(body, "Open Library");
    const docs = Array.isArray(parsed["docs"]) ? parsed["docs"] : undefined;
    if (docs === undefined) throw new Error("Open Library search response is unavailable.");
    return docs.slice(0, request.limit).flatMap((entry, index) => {
      const item = record(entry);
      const key = textValue(item?.["key"], 256);
      const title = textValue(item?.["title"], 512);
      if (!key || !title) return [];
      const authors = Array.isArray(item?.["author_name"])
        ? item["author_name"].filter((a): a is string => typeof a === "string").slice(0, 8).join(", ")
        : "";
      return [{
        rank: index + 1,
        title,
        authors,
        firstPublishYear: numberValue(item?.["first_publish_year"]),
        editionCount: numberValue(item?.["edition_count"]),
        url: `https://openlibrary.org${key}`
      }];
    });
  }
};

export const EXTRA_PUBLIC_BROWSER_ADAPTERS: readonly PublicBrowserAdapterDefinition[] = [
  CRATES_ADAPTER,
  NPM_ADAPTER,
  WIKIPEDIA_ADAPTER,
  HACKERNEWS_ADAPTER,
  COINGECKO_ADAPTER,
  CROSSREF_ADAPTER,
  OPEN_LIBRARY_ADAPTER
];

export const EXTRA_PUBLIC_BROWSER_ADAPTER_BY_ID: ReadonlyMap<string, PublicBrowserAdapterDefinition> = new Map(
  EXTRA_PUBLIC_BROWSER_ADAPTERS.map(adapter => [adapter.recipe.id, adapter])
);
