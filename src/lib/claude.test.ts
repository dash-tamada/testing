import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractJson } from "@/lib/claude";

const Review = z.object({ summary: z.string(), items: z.array(z.object({ id: z.string(), ok: z.boolean() })) });

describe("extractJson (CLI structured replies)", () => {
  it("parses plain JSON", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });
  it("parses a fenced block", () => {
    expect(extractJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
  });
  it("finds the object inside prose", () => {
    expect(extractJson('Here you go:\n{"a":3,"b":[1,2]}\nHope that helps.')).toEqual({ a: 3, b: [1, 2] });
  });
  it("returns undefined for non-JSON", () => {
    expect(extractJson("no json here")).toBeUndefined();
    expect(extractJson("{not: valid")).toBeUndefined();
  });
  it("output validates against the zod schema the API path uses", () => {
    const parsed = extractJson('```\n{"summary":"ok","items":[{"id":"x","ok":true}]}\n```');
    expect(Review.safeParse(parsed).success).toBe(true);
    expect(Review.safeParse(extractJson('{"summary":"ok"}')).success).toBe(false);
  });
  it("schema converts to JSON Schema for the CLI prompt", () => {
    const js = z.toJSONSchema(Review) as { type: string; required: string[] };
    expect(js.type).toBe("object");
    expect(js.required).toEqual(expect.arrayContaining(["summary", "items"]));
  });
});
