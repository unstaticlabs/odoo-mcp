import { createHash } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { TEXT_PAGE_DEFAULT_LIMIT, textPage, type TextPage } from "../../src/capabilities/text_page.js";
import { OdooClient } from "../../src/odoo/client.js";
import { requestContext } from "./fixtures.js";

const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map((close) => close()));
});

const escaped = (text: string) => JSON.stringify(text).length - 2;

/** Read every page of `value`, following next_offset from offset 0. */
function allPages(value: string, limit: number): TextPage[] {
  const pages = [textPage(value, 0, limit)];
  while (pages.at(-1)!.has_more) pages.push(textPage(value, pages.at(-1)!.next_offset as number, limit));
  return pages;
}

// Characters whose escape is longer than themselves, surrogate pairs, lone
// surrogates, CJK and accented letters, mixed with ordinary text.
const awkward = fc.constantFrom("\"", "\\", "\n", "\r", "\t", "\b", "\f", "\u0000", "\u001f", "\u007f",
  "\u2028", "😀", "👩‍💻", "\ud800", "\udfff", "中", "é", "·", "<p class=\"x\">", "</p>");
const text = fc.array(fc.oneof(awkward, fc.string({ unit: "binary", maxLength: 8 })), { maxLength: 60 })
  .map((parts) => parts.join(""));
// The schema floor is 1,000; any limit of at least six (the longest escape of
// one code point) must still move forward, and small limits force many pages.
const limit = fc.integer({ min: 6, max: 64 });

describe("text pages", () => {
  it("join back into the exact value, each within its escaped limit", async () => {
    await fc.assert(fc.property(text, limit, (value, max) => {
      const pages = allPages(value, max);
      expect(pages.map((page) => page.content).join("")).toBe(value);
      for (const page of pages) expect(escaped(page.content)).toBeLessThanOrEqual(max);
      expect(pages.at(-1)).toMatchObject({ has_more: false, next_offset: false });
    }));
  });

  it("count code points, never split a surrogate pair, and fill each page", async () => {
    await fc.assert(fc.property(text, limit, (value, max) => {
      const points = Array.from(value);
      let offset = 0;
      for (const page of allPages(value, max)) {
        expect(page.offset).toBe(offset);
        expect(page.total_characters).toBe(points.length);
        const pagePoints = Array.from(page.content);
        expect(pagePoints).toEqual(points.slice(offset, offset + pagePoints.length));
        offset += pagePoints.length;
        if (page.has_more) {
          expect(page.next_offset).toBe(offset);
          // Greedy: the next code point would not have fitted.
          expect(escaped(page.content + points[offset])).toBeGreaterThan(max);
        }
      }
      expect(offset).toBe(points.length);
    }));
  });

  it("starts any page at the requested code point and reports one digest of the whole value", async () => {
    await fc.assert(fc.property(text, limit, fc.nat(80), (value, max, start) => {
      const points = Array.from(value);
      const page = textPage(value, start, max);
      expect(points.slice(start).join("").startsWith(page.content)).toBe(true);
      expect(page.sha256).toBe(createHash("sha256").update(value, "utf8").digest("hex"));
      if (start >= points.length) expect(page).toMatchObject({ content: "", has_more: false, next_offset: false });
    }));
  });
});

const DESCRIPTION = Array.from({ length: 900 }, (_, index) =>
  `<p data-row="${index}">Écriture n°${index} : « justificatif » \\ "rapproché" — reste à lettrer.</p>\n`).join("");

type OdooCall = { model: string; method: string; body: Record<string, unknown> };

async function connected(row: Record<string, unknown> | undefined) {
  const calls: OdooCall[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const [model, method] = String(input).split("/json/2/")[1]!.split("/").map(decodeURIComponent);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ model: model!, method: method!, body });
    if (method === "read") {
      const fields = body.fields as string[];
      return Response.json(row ? [{ id: row.id, ...Object.fromEntries(fields.map((field) => [field, row[field]])) }] : []);
    }
    throw new Error(`Unexpected Odoo call ${model}.${method}`);
  });
  const server = createCapabilityRegistry(new OdooClient(8, 1024 * 1024, fetcher)).createServer(requestContext());
  const client = new Client({ name: "text-page-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closeCallbacks.push(async () => {
    await client.close();
    await server.close();
  });
  const read = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "odoo_read_records", arguments: { model: "project.task", ...args } });
    return { result, text: String((result.content as Array<{ text?: string }>)[0]?.text) };
  };
  return { read, calls };
}

describe("odoo_read_records text_page", () => {
  const task = { id: 42, display_name: "Synthetic long brief", description: DESCRIPTION };

  it("reads a long description in pages that parse, join into the value and stay under a 16,000-character result", async () => {
    const { read, calls } = await connected(task);
    const contents: string[] = [];
    let offset: number | false = 0;
    let announced: number | undefined;
    while (offset !== false) {
      const { result, text } = await read({ ids: [42], text_page: { field: "description", offset } });
      expect(result.isError).not.toBe(true);
      const envelope = JSON.parse(text) as { data: { records: Array<Record<string, unknown>>; text_page: TextPage } };
      expect(envelope.data.records).toEqual([{
        id: 42,
        _ref: { model: "project.task", id: 42, display_name: "project.task,42", url: expect.stringMatching(/\/odoo\/project\.task\/42$/) }
      }]);
      const page = envelope.data.text_page;
      announced ??= page.total_characters;
      expect(page.total_characters).toBe(announced);
      contents.push(page.content);
      // OpenClaw drops the text mirror and measures the structured content
      // pretty-printed under a "structuredContent:" heading.
      const projected = `structuredContent:\n${JSON.stringify(result.structuredContent, null, 2)}`;
      expect(projected.length).toBeLessThan(16_000);
      expect(escaped(page.content)).toBeLessThanOrEqual(TEXT_PAGE_DEFAULT_LIMIT);
      offset = page.next_offset;
    }
    expect(contents.length).toBeGreaterThanOrEqual(2);
    expect(contents.join("")).toBe(DESCRIPTION);
    expect(Array.from(contents.join("")).length).toBe(announced);
    expect(new Set(calls.map((call) => `${call.model}.${call.method}`))).toEqual(new Set(["project.task.read"]));
    expect(calls[0]!.body).toMatchObject({ ids: [42], fields: ["description"] });
  });

  it.each(["name", "display_name"])("never repeats a paged %s outside its page", async (field) => {
    const long = "Nom de tâche très long ".repeat(3_000);
    const { read } = await connected({ ...task, name: long, display_name: long });
    const { result } = await read({ ids: [42], text_page: { field } });
    const page = (result.structuredContent as { data: { text_page: TextPage } }).data.text_page;
    expect(page.total_characters).toBe(long.length);
    expect(page.has_more).toBe(true);
    const projected = `structuredContent:\n${JSON.stringify(result.structuredContent, null, 2)}`;
    expect(projected.length).toBeLessThan(16_000);
  });

  it("accepts every next_offset of a value as long as the read allows", async () => {
    const ascii = "a".repeat(8_300_000);
    const { read } = await connected({ ...task, description: ascii });
    const { result } = await read({ ids: [42], text_page: { field: "description", offset: 8_290_000 } });
    const page = (result.structuredContent as { data: { text_page: TextPage } }).data.text_page;
    expect(page).toMatchObject({ offset: 8_290_000, next_offset: false, has_more: false, total_characters: 8_300_000 });
    expect(page.content).toHaveLength(10_000);
  });

  it("honours a larger limit up to the maximum", async () => {
    const { read } = await connected(task);
    const { text } = await read({ ids: [42], text_page: { field: "description", limit: 48_000 } });
    const page = (JSON.parse(text) as { data: { text_page: TextPage } }).data.text_page;
    expect(escaped(page.content)).toBeLessThanOrEqual(48_000);
    expect(escaped(page.content)).toBeGreaterThan(47_000);
    expect(page.has_more).toBe(true);
  });

  it("pages a value the ordinary 1 MiB read cap refuses", async () => {
    const large = "<p>" + "Pièce justificative rapprochée. ".repeat(48_000) + "</p>";
    const { read } = await connected({ ...task, description: large });
    const whole = await read({ ids: [42], fields: ["description"] });
    expect(whole.result.isError).toBe(true);
    expect(JSON.parse(whole.text)).toMatchObject({ error: { code: "ODOO_PAYLOAD_TOO_LARGE" } });
    const { result } = await read({ ids: [42], text_page: { field: "description", offset: 1_000_000 } });
    expect(result.isError).not.toBe(true);
    const page = (result.structuredContent as { data: { text_page: TextPage } }).data.text_page;
    // The value is BMP-only, so code points and UTF-16 units coincide here.
    expect(page.total_characters).toBe(large.length);
    expect(page.content).toBe(large.slice(1_000_000, 1_000_000 + page.content.length));
    expect(page.next_offset).toBe(1_000_000 + page.content.length);
  });

  it("returns an empty value as one empty page", async () => {
    const { read } = await connected({ ...task, description: false });
    const { result } = await read({ ids: [42], text_page: { field: "description" } });
    expect(result.structuredContent).toMatchObject({
      data: { text_page: { content: "", offset: 0, next_offset: false, has_more: false, total_characters: 0 } }
    });
  });

  it("reports a record it cannot read as missing", async () => {
    const { read } = await connected(undefined);
    const { result } = await read({ ids: [42], text_page: { field: "description" } });
    expect(result.structuredContent).toMatchObject({ data: { records: [], missing_ids: [42] } });
    expect((result.structuredContent as { data: object }).data).not.toHaveProperty("text_page");
  });

  it.each([
    { name: "two records", args: { ids: [42, 43], text_page: { field: "description" } } },
    { name: "a field list", args: { ids: [42], fields: ["name"], text_page: { field: "description" } } },
    { name: "a specification", args: { ids: [42], specification: { name: {} }, text_page: { field: "description" } } }
  ])("refuses $name before calling Odoo", async ({ args }) => {
    const { read, calls } = await connected(task);
    const { result, text } = await read(args);
    expect(result.isError).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "TEXT_PAGE_SELECTION", outcome: "not_applied" } });
    expect(calls).toEqual([]);
  });

  it("refuses to page a value that is not text", async () => {
    const { read } = await connected({ ...task, user_ids: [7, 9] });
    const { result, text } = await read({ ids: [42], text_page: { field: "user_ids" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "TEXT_PAGE_NOT_TEXT" } });
  });

  it("keeps an ordinary read unchanged", async () => {
    const { read, calls } = await connected(task);
    const { result } = await read({ ids: [42], fields: ["description"] });
    expect(result.structuredContent).toMatchObject({ data: { records: [{ id: 42, description: DESCRIPTION }], missing_ids: [] } });
    expect((result.structuredContent as { data: object }).data).not.toHaveProperty("text_page");
    expect(calls[0]!.body).toMatchObject({ fields: ["description"] });
  });
});
