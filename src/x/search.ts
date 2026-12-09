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
const MAX_PROVIDER_MESSAGE_LENGTH = 240;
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

  async function firstTweetApiPage(
    client: TweetApiClient,
    query: string,
    type: PostType,
    signal: AbortSignal | undefined
  ) {
    const deadline = retryAt.get(type) ?? 0;
    const now = Date.now();
    if (deadline > now)
      return {
        fallbackReason: `TweetAPI search is cooling down after a failure; retry TweetAPI in ${Math.ceil((deadline - now) / 1000)} seconds`,
      };
    retryAt.delete(type);
    try {
      return await tweetApiSearch(client, query, type, undefined, signal);
    } catch (error) {
      // Cancellation and invalid input say nothing about provider health.
      signal?.throwIfAborted();
      if (error instanceof TweetApiError && !error.fallbackable) throw error;
      retryAt.set(type, Date.now() + SEARCH_COOLDOWN_MS);
      const reason =
        error instanceof TweetApiError
          ? capText(error.message, MAX_PROVIDER_MESSAGE_LENGTH)
          : "TweetAPI request failed or timed out.";
      return { fallbackReason: `TweetAPI search failed (${reason.replace(/\.$/, "")})` };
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
    let fallbackReason: string | undefined;
    if (postType && client) {
      const attempt = await firstTweetApiPage(client, query, postType, signal);
      if (!("fallbackReason" in attempt)) return attempt;
      fallbackReason = attempt.fallbackReason;
    }
    try {
      const raw = await get("/Search", {
        q: query,
        type: type[0]?.toUpperCase() + type.slice(1),
        count: p.count ?? 20,
        cursor: p.cursor,
      });
      const page = extractTimeline(raw, true);
      signal?.throwIfAborted();
      const result = {
        items: type === "people" ? page.users : page.tweets,
        ...compact({ next_cursor: page.next_cursor }),
      };
      if (!fallbackReason) return result;
      return {
        ...result,
        provider: "twitter283",
        notice: `${fallbackReason}; results from twitter283 fallback.`,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (fallbackReason) {
        const message = error instanceof Error ? error.message : "request failed.";
        throw new Error(
          `${fallbackReason}; twitter283 fallback also failed: ${capText(message, MAX_PROVIDER_MESSAGE_LENGTH)}`
        );
      }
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
