import { type Static, Type } from "typebox";
import { type Query, XApiError } from "./client.js";
import {
  at,
  capText,
  compact,
  extractTimeline,
  normalizeCommunity,
  normalizeListSearch,
  requireArray,
} from "./normalize.js";
import { cursor, reference, XToolError } from "./tool-input.js";
import { TWEETAPI_SETUP_HINT, type TweetApiClient, TweetApiError } from "./tweetapi.js";

export const searchParameters = Type.Object({
  query: reference(
    "X search query (supports operators for posts), or keywords for people/lists/communities."
  ),
  // Pass options to the constructor: spreading a schema drops TypeBox's hidden metadata
  // and makes Type.Optional emit an enumerable ~optional that Gemini rejects.
  type: Type.Optional(
    Type.Enum(["top", "latest", "people", "photos", "videos", "lists", "communities"], {
      description:
        "top (default) / latest = posts ranked / newest; people; photos; videos; lists; communities. There is no posts type.",
    })
  ),
  count: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 50,
      description:
        "Requested Search page size, default 20. Lists/communities and TweetAPI top/latest use the provider's page size (count ignored).",
    })
  ),
  cursor,
});

type SearchParams = Static<typeof searchParameters> & { cursor?: string };
type Get = (endpoint: string, query: Query) => Promise<unknown>;
type PostType = "top" | "latest";
const TWEETAPI_CURSOR_PREFIX = "tweetapi:";
const SEARCH_COOLDOWN_MS = 30_000;
const EMPTY_SEARCH_NOTICE =
  "No results on this first page. This may be a real empty result, limited visibility of sensitive accounts or old posts, or provider degradation; it does not prove no posts exist. Broaden the query or use x_user_tweets for a known account.";

// Queries, cursors and arbitrary extra parameters may contain secrets. Do not echo them.
function searchError(
  type: NonNullable<SearchParams["type"]>,
  code: string,
  field: string,
  message: string
) {
  return new XToolError({
    code,
    field,
    message,
    suggestedAction:
      "To explicitly restart page one, replace the next_call query placeholder with your original non-sensitive query and use cursor:null. This is a new search, not continuation of the failed page.",
    next_call: { tool: "x_search", arguments: { query: "<original query>", type, cursor: null } },
  });
}

export function createSearch(getTweetApi?: () => TweetApiClient | undefined) {
  // TweetAPI cooldown: at most two deadlines per tool instance; no query/result/error cache or timer.
  const retryAt = new Map<PostType, number>();

  async function tweetApiSearch(
    client: TweetApiClient,
    query: string,
    type: PostType,
    cursor: string | undefined,
    signal: AbortSignal | undefined
  ) {
    const page = await client.search(query, type === "top" ? "Top" : "Latest", cursor, signal);
    signal?.throwIfAborted();
    return {
      items: page.items,
      ...compact({
        next_cursor: page.next_cursor ? `${TWEETAPI_CURSOR_PREFIX}${page.next_cursor}` : undefined,
      }),
      provider: "tweetapi",
    };
  }

  async function twitter283Search(p: SearchParams, query: string, get: Get) {
    const type = p.type ?? "top";
    const raw = await get("/Search", {
      q: query,
      type: type[0]?.toUpperCase() + type.slice(1),
      count: p.count ?? 20,
      cursor: p.cursor,
    });
    const page = extractTimeline(raw, true);
    return {
      items: type === "people" ? page.users : page.tweets,
      ...compact({ next_cursor: page.next_cursor }),
    };
  }

  /** twitter283 as the fallback after a TweetAPI failure or during the TweetAPI cooldown. */
  async function twitter283Fallback(
    p: SearchParams,
    query: string,
    get: Get,
    signal: AbortSignal | undefined,
    reason: string
  ) {
    try {
      const page = await twitter283Search(p, query, get);
      signal?.throwIfAborted();
      return {
        ...page,
        provider: "twitter283",
        notice: `${reason}; results from twitter283 fallback.`,
      };
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : "request failed.";
      throw new Error(`${reason}; twitter283 fallback also failed: ${capText(message, 240)}`);
    }
  }

  async function getPage(p: SearchParams, get: Get, signal?: AbortSignal) {
    const query = p.query.trim();
    const type = p.type ?? "top";
    const postType = type === "top" || type === "latest" ? type : undefined;
    if (!query)
      throw searchError(type, "INVALID_QUERY", "query", "Search query must not be blank.");
    if (p.cursor?.startsWith(TWEETAPI_CURSOR_PREFIX)) {
      const token = p.cursor.slice(TWEETAPI_CURSOR_PREFIX.length);
      if (!postType || !token.trim())
        throw searchError(
          type,
          "INVALID_CURSOR",
          "cursor",
          "TweetAPI cursors require the same top/latest search and a non-empty cursor."
        );
      signal?.throwIfAborted();
      const client = getTweetApi?.();
      if (!client) throw new Error(TWEETAPI_SETUP_HINT);
      // A TweetAPI cursor has no meaning to twitter283: continuation never switches providers.
      return tweetApiSearch(client, query, postType, token, signal);
    }
    if (type === "lists") {
      const raw = await get("/ListSearch", { q: query, cursor: p.cursor });
      requireArray(at(raw, "lists"), "list search");
      return { items: normalizeListSearch(raw) };
    }
    if (type === "communities") {
      const raw = await get("/CommunitiesSearchSlice", { q: query, cursor: p.cursor });
      const slice = at(raw, "data", "communities_search_slice");
      return {
        items: requireArray(at(slice, "items_results"), "community search")
          .map(normalizeCommunity)
          .filter(Boolean),
        ...compact({ next_cursor: at(slice, "slice_info", "next_cursor") }),
      };
    }
    const client = postType && !p.cursor ? getTweetApi?.() : undefined;
    if (postType && client) {
      const deadline = retryAt.get(postType) ?? 0;
      if (deadline > Date.now())
        return twitter283Fallback(
          p,
          query,
          get,
          signal,
          `TweetAPI search is cooling down after a failure; retry TweetAPI in ${Math.ceil((deadline - Date.now()) / 1000)} seconds`
        );
      retryAt.delete(postType);
      try {
        return await tweetApiSearch(client, query, postType, undefined, signal);
      } catch (error) {
        // Caller cancellation must never trigger provider fallback or poison provider health.
        signal?.throwIfAborted();
        if (error instanceof TweetApiError && !error.fallbackable) throw error;
        retryAt.set(postType, Date.now() + SEARCH_COOLDOWN_MS);
        const reason =
          error instanceof TweetApiError
            ? capText(error.message, 240)
            : "TweetAPI request failed or timed out.";
        return twitter283Fallback(
          p,
          query,
          get,
          signal,
          `TweetAPI search failed (${reason.replace(/\.$/, "")})`
        );
      }
    }
    try {
      const page = await twitter283Search(p, query, get);
      signal?.throwIfAborted();
      return page;
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !(error instanceof XApiError) ||
        !postType ||
        (!error.retryable && error.status !== 401 && error.status !== 403 && error.status !== 429)
      )
        throw error;
      // A twitter283 cursor has no meaning to TweetAPI. Never silently restart page 1.
      if (p.cursor)
        throw searchError(
          type,
          "CURSOR_PROVIDER_MISMATCH",
          "cursor",
          "twitter283 search failed. Cannot switch providers with a twitter283 cursor."
        );
      throw new XApiError(`${error.message} ${TWEETAPI_SETUP_HINT}`, error.retryable, error.status);
    }
  }

  return async (params: SearchParams, get: Get, signal?: AbortSignal) => {
    const page = await getPage(params, get, signal);
    if (params.cursor || page.items.length) return page;
    return { ...page, notice: [at(page, "notice"), EMPTY_SEARCH_NOTICE].filter(Boolean).join(" ") };
  };
}
