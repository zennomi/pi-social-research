// Explicit, opt-in quota-consuming check. Never print credentials or provider payloads.
import assert from "node:assert/strict";
import { createXClient } from "../src/x/client.ts";
import { registerXTools } from "../src/x/tools.ts";
import {
  createTweetApiClient,
  TWEETAPI_PRIMARY_TIMEOUT_MS,
  TweetApiError,
} from "../src/x/tweetapi.ts";

const hasRapidApi = Boolean(process.env.RAPIDAPI_KEY?.trim());
if (!hasRapidApi && !process.env.TWEETAPI_KEY?.trim())
  throw new Error("Set RAPIDAPI_KEY and/or TWEETAPI_KEY to run this live check.");
const client = createXClient({ apiKey: process.env.RAPIDAPI_KEY });
let rawBytes = 0;
const tracked = {
  rateLimit: client.rateLimit,
  resolveUserId: client.resolveUserId,
  async get(endpoint, query, signal) {
    const raw = await client.get(endpoint, query, signal);
    rawBytes += Buffer.byteLength(JSON.stringify(raw));
    return raw;
  },
};
const tweetApi = process.env.TWEETAPI_KEY?.trim()
  ? createTweetApiClient({
      apiKey: process.env.TWEETAPI_KEY,
      timeoutMs: TWEETAPI_PRIMARY_TIMEOUT_MS,
      async fetch(input, init) {
        const response = await fetch(input, init);
        if (response.ok) rawBytes += (await response.clone().arrayBuffer()).byteLength;
        return response;
      },
    })
  : undefined;
function toolsFor(search) {
  const tools = new Map();
  registerXTools(
    { registerTool: (tool) => tools.set(tool.name, tool) },
    () => tracked,
    () => search
  );
  return tools;
}
const tools = toolsFor(tweetApi);
const cases = [
  ["x_search", { query: "claude", type: "people", count: 10 }],
  ["x_get_tweet", { tweet: "1768778186186195177" }],
  ["x_get_tweet", { tweet: "1435259982786740233", include: "none" }],
  ["x_get_article", { tweet: "1905545699552375179" }],
  ["x_get_user", { users: ["@AnthropicAI"] }],
  ["x_user_tweets", { user: "@AnthropicAI" }],
  ["x_user_network", { user: "@AnthropicAI", relation: "following", count: 20 }],
  ["x_list", { list_id: "1585430245762441216" }],
  [
    "x_community",
    { community_id: "1502929685792976898", view: "tweets", sort: "likes", time_filter: "week" },
  ],
  ["x_trends", { woeid: 1, count: 10 }],
];
let failures = 0;
let checks = 0;
async function check(name, params, registry = tools, expectedProvider) {
  checks++;
  rawBytes = 0;
  try {
    const result = await registry.get(name).execute("live-check", params);
    const data = result.structuredContent;
    const normalizedBytes = Buffer.byteLength(JSON.stringify(data));
    const modelBytes = Buffer.byteLength(result.content[0].text);
    assert.ok(data && typeof data === "object", name);
    assert.ok(modelBytes < 52_000, `${name} model-facing output is oversized`);
    // Empty search pages include diagnostic notices and can exceed the raw empty envelope.
    if (!Array.isArray(data.items) || data.items.length > 0)
      assert.ok(normalizedBytes < rawBytes, `${name} didn't slim the provider response`);
    if (Array.isArray(data.items) && !params.cursor)
      assert.ok(data.items.length > 0, `${name} empty first listing`);
    if (name === "x_get_tweet") {
      assert.equal(data.tweet.id, params.tweet);
      if (params.include !== "none") assert.ok(data.replies.length > 0);
    }
    if (name === "x_get_article") assert.ok(data.markdown.length > 1000);
    if (expectedProvider) {
      assert.equal(data.provider, expectedProvider);
      assert.equal(result.details.provider, expectedProvider);
      if (data.next_cursor)
        assert.equal(data.next_cursor.startsWith("tweetapi:"), expectedProvider === "tweetapi");
    }
    if (!result.details.full_output_path)
      assert.deepEqual(JSON.parse(result.content[0].text), data);
    console.log(
      `${name} (${params.type ?? params.include ?? "default"}, ${data.provider ?? "twitter283"}): raw=${rawBytes} normalized=${normalizedBytes} model=${modelBytes} bytes`
    );
    return data;
  } catch (error) {
    failures++;
    // Clients redact provider errors; assertions above never contain payloads or keys.
    console.error(`${name}: ${error.message}`);
    return undefined;
  }
}
if (hasRapidApi) for (const [name, params] of cases) await check(name, params);
else console.log("twitter283 live checks skipped: RAPIDAPI_KEY not set.");
const searchCase = { query: '"Claude Code" min_faves:100', count: 10 };
if (tweetApi) {
  console.log("TweetAPI live top/latest search checks (primary provider):");
  for (const type of ["latest", "top"]) {
    const params = { ...searchCase, type };
    const first = await check("x_search", params, tools, "tweetapi");
    if (type === "latest" && first?.next_cursor)
      await check("x_search", { ...params, cursor: first.next_cursor }, tools, "tweetapi");
  }
  if (hasRapidApi) {
    console.log("twitter283 live fallback check (simulated TweetAPI outage):");
    const outage = toolsFor({
      async search() {
        throw new TweetApiError("Simulated TweetAPI HTTP 503.");
      },
    });
    await check("x_search", { ...searchCase, type: "latest" }, outage, "twitter283");
  }
} else {
  console.log("TweetAPI live checks skipped: TWEETAPI_KEY not set; searching twitter283 directly.");
  await check("x_search", { ...searchCase, type: "latest" });
}
console.log(
  `${checks - failures}/${checks} live checks passed; twitter283 remaining=${client.rateLimit.remaining ?? "unknown"}`
);
if (failures) process.exitCode = 1;
