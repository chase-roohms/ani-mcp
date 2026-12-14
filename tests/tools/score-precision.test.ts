import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { http, HttpResponse } from "msw";
import { createTestClient } from "../helpers/server.js";
import { mswServer } from "../helpers/msw.js";
import { listHandler, mediaListEntryHandler } from "../helpers/handlers.js";
import { makeEntry } from "../fixtures.js";
import { clearUndoStack } from "../../src/engine/undo.js";
import { AddToListInputSchema, RateInputSchema } from "../../src/schemas.js";
import {
  LIST_LOOKUP_QUERY,
  USER_LIST_QUERY,
  MEDIA_LIST_ENTRY_QUERY,
  COMPLETED_BY_DATE_QUERY,
} from "../../src/api/queries.js";

let client: Awaited<ReturnType<typeof createTestClient>>;
const writes: Array<{ query: string; variables: Record<string, number> }> = [];

beforeAll(async () => {
  vi.stubEnv("ANILIST_TOKEN", "fake-test-token");
  vi.stubEnv("ANILIST_SCORE_FORMAT", "POINT_100");
  client = await createTestClient();
});
afterAll(async () => {
  await client.cleanup();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  clearUndoStack();
  writes.length = 0;
  mswServer.use(
    http.post("https://graphql.anilist.co", async ({ request }) => {
      const body = (await request.clone().json()) as (typeof writes)[number];
      if (!body.query.includes("mutation SaveMediaListEntry")) return;
      writes.push(body);
      return HttpResponse.json({
        data: {
          SaveMediaListEntry: {
            id: 123,
            status: "COMPLETED",
            ...body.variables,
          },
        },
      });
    }),
  );
});

describe.each(["anilist_rate", "anilist_add_to_list"])(
  "%s precision",
  (name) => {
    const base =
      name === "anilist_rate"
        ? { mediaId: 42 }
        : { mediaId: 42, status: "COMPLETED" };
    it.each([
      [{ scoreRaw: 97 }, 97],
      [{ score: 97 }, 97],
      [{ score: 9.7 }, 97],
      [{ scoreRaw: 100 }, 100],
      [{ score: 10 }, 100],
      [{ scoreRaw: 10 }, 10],
      [{ scoreRaw: 1 }, 1],
      [{ scoreRaw: 0 }, 0],
    ] as const)(
      "sends %j as %i without losing precision",
      async (args, raw) => {
        const result = await client.callTool(name, { ...base, ...args });
        expect(writes).toHaveLength(1);
        expect(writes[0].variables).toEqual({ ...base, scoreRaw: raw });
        expect(writes[0].query).toContain("scoreRaw: score(format: POINT_100)");
        if (raw) expect(result).toContain(raw + "/100");
        else if (name === "anilist_rate")
          expect(result).toContain("Score removed");
      },
    );

    it("rejects ambiguous, out-of-range and unrepresentable inputs", () => {
      const schema =
        name === "anilist_rate" ? RateInputSchema : AddToListInputSchema;
      for (const args of [
        { scoreRaw: 1, score: 1 },
        { scoreRaw: 97.5 },
        { scoreRaw: 101 },
        { scoreRaw: -1 },
        { score: 9.75 },
        { score: 10.1 },
        { score: 101 },
      ]) {
        expect(schema.safeParse({ ...base, ...args }).success).toBe(false);
      }
      expect(schema.safeParse(base).success).toBe(
        name === "anilist_add_to_list",
      );
    });
  },
);

it("leaves the score out for a status-only change", async () => {
  await client.callTool("anilist_add_to_list", {
    mediaId: 42,
    status: "CURRENT",
  });
  expect(writes[0].variables).toEqual({ mediaId: 42, status: "CURRENT" });
});

it("keeps decimal precision in list output and undo snapshots", async () => {
  for (const query of [
    USER_LIST_QUERY,
    LIST_LOOKUP_QUERY,
    MEDIA_LIST_ENTRY_QUERY,
    COMPLETED_BY_DATE_QUERY,
  ]) {
    expect(query).toContain("score(format: POINT_10_DECIMAL)");
  }
  mswServer.use(
    listHandler([makeEntry({ id: 42, score: 9.7 })]),
    mediaListEntryHandler({
      id: 1,
      mediaId: 42,
      status: "COMPLETED",
      score: 9.7,
      progress: 5,
      progressVolumes: 0,
    }),
  );
  expect(
    await client.callTool("anilist_list", { username: "testuser" }),
  ).toContain("97/100");
  await client.callTool("anilist_rate", { mediaId: 42, scoreRaw: 92 });
  await client.callTool("anilist_undo");
  expect(writes.map((w) => w.variables.scoreRaw)).toEqual([92, 97]);
});
