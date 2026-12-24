import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { OdooClient } from "../../src/odoo/client.js";
import { assertBoundedJson } from "../../src/odoo/schemas.js";
import { requestContext } from "./fixtures.js";

const LIMIT = 262_144;
const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map((close) => close()));
});

async function connected(fetcher: typeof fetch) {
  const server = createCapabilityRegistry(new OdooClient(8, 1024 * 1024, fetcher)).createServer(requestContext());
  const client = new Client({ name: "json-limit-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closeCallbacks.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function odoo() {
  return vi.fn<typeof fetch>(async () => Response.json(true));
}

function update(description: string) {
  return {
    name: "odoo_update_records",
    arguments: { model: "project.task", ids: [42], values: { description } }
  };
}

function writeBodies(fetcher: ReturnType<typeof odoo>) {
  return fetcher.mock.calls
    .filter(([url]) => String(url).endsWith("/json/2/project.task/write"))
    .map(([, init]) => String(init?.body));
}

/** Bytes of the request around an empty description: ids, context, JSON syntax. */
async function envelopeBytes(): Promise<number> {
  const fetcher = odoo();
  await (await connected(fetcher)).callTool(update(""));
  return Buffer.byteLength(writeBodies(fetcher)[0]!);
}

function errorOf(result: { content?: unknown }) {
  const [first] = result.content as Array<{ text: string }>;
  return (JSON.parse(first!.text) as { error: Record<string, unknown> }).error;
}

describe("JSON argument size limit", () => {
  it.each([
    ["ASCII", "x", 1],
    ["two-byte", "é", 2],
    ["four-byte", "😀", 4]
  ])("sends a request of exactly the limit and refuses one more byte: %s text", async (_label, character, width) => {
    const room = LIMIT - await envelopeBytes();
    const exact = character.repeat(Math.floor(room / width)) + "x".repeat(room % width);
    const fetcher = odoo();
    const client = await connected(fetcher);

    const accepted = await client.callTool(update(exact));
    expect(accepted.isError).not.toBe(true);
    expect(writeBodies(fetcher).map((body) => Buffer.byteLength(body))).toEqual([LIMIT]);

    const refused = await client.callTool(update(`${exact}x`));
    expect(refused.isError).toBe(true);
    expect(errorOf(refused)).toMatchObject({
      code: "JSON_TOO_LARGE",
      message: expect.stringContaining(`JSON is ${LIMIT + 1} bytes, which exceeds the ${LIMIT}-byte limit`),
      outcome: "not_applied",
      stage: "preflight",
      retryable: false,
      known: { request_sent: "no" }
    });
    expect(writeBodies(fetcher)).toHaveLength(1);
  });

  it("tells a caller who sends a file how it is counted and what to use instead", async () => {
    const fetcher = odoo();
    const file = Buffer.alloc(200 * 1024, 7);
    const kwargs = { filename: "synthetic.pdf", content_base64: file.toString("base64"), content_type: "application/pdf" };
    const result = await (await connected(fetcher)).callTool({
      name: "odoo_call_method",
      arguments: { model: "usl.document", method: "upload_from_odoo", kwargs }
    });
    const error = errorOf(result);
    // The file itself is below the limit; only its encoded form is above it.
    expect(file.byteLength).toBeLessThan(LIMIT);
    expect(error.code).toBe("JSON_TOO_LARGE");
    expect(error.message).toContain(`JSON is ${Buffer.byteLength(JSON.stringify(kwargs))} bytes`);
    expect(error.message).toContain("base64 counts at its encoded size, not its decoded size");
    expect(error.recovery).toContain("projects_attach_file");
    expect(error.recovery).toContain("documents_attach_source_evidence");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("points at the other arguments when a file with its own limit is accepted", async () => {
    const reconciliation = { targetModel: "ir.attachment", suggestedTool: "odoo_search_records", instructions: "Read." };
    const context = { payload: "x".repeat(768 * 1024) };
    const client = new OdooClient(8, 1024 * 1024, odoo());
    for (const [model, method, kwargs, options] of [
      ["ir.attachment", "create", { vals_list: [{ raw: "AA==" }], context }, { requestBudget: "project_attachment" as const }],
      ["account.move", "attach_source_evidence", { data_base64: "AA==", context }, { requestBinary: { field: "data_base64", byteSize: 1 } }]
    ] as const) {
      await expect(client.call(requestContext(), model, method, kwargs, { kind: "mutation", reconciliation, ...options }))
        .rejects.toMatchObject({ code: "JSON_TOO_LARGE", recovery: expect.stringMatching(/shorten the other arguments/) });
    }
  });

  it("counts bytes, not characters", () => {
    expect(() => assertBoundedJson("é".repeat(24), 50)).not.toThrow();
    expect(() => assertBoundedJson("é".repeat(25), 50)).toThrow("JSON is 52 bytes, which exceeds the 50-byte limit");
  });

  it("states the limit in the description of each tool whose content can reach it", async () => {
    const { tools } = await (await connected(odoo())).listTools();
    const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
    for (const name of [
      "odoo_create_records", "odoo_update_records", "odoo_call_method",
      "projects_create_task", "projects_update_task", "expenses_configure_draft_vendor_bill",
      "expenses_split_draft", "expenses_correct_draft_family"
    ]) expect(description(name), name).toContain(`${LIMIT} UTF-8 bytes`);
    for (const name of ["odoo_create_records", "odoo_update_records", "odoo_call_method"]) {
      expect(description(name), name).toMatch(/Base64 counts at its encoded size/);
    }
  });
});
