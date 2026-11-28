import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { OdooClient } from "../../src/odoo/client.js";
import { requestContext } from "./fixtures.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

interface Odoo {
  /** Fields this Odoo release lacks on account.move. */
  missing?: string[];
  /** Override the error Odoo answers to a rejected account.move read. */
  error?: (field: string) => string;
  /** fields_get claims every field exists. */
  declareAll?: boolean;
}

async function connect(odoo: Odoo) {
  const calls: Array<{ method: string; body: Record<string, any> }> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    const method = url.split("/").slice(-2).join(".");
    calls.push({ method, body });
    if (method === "account.move.fields_get") {
      return Response.json(Object.fromEntries(body.allfields
        .filter((field: string) => odoo.declareAll || !odoo.missing?.includes(field))
        .map((field: string) => [field, { type: "char" }])));
    }
    if (method === "account.move.read") {
      const absent = (body.fields as string[]).find((field) => odoo.missing?.includes(field));
      if (absent) {
        const message = odoo.error ? odoo.error(absent) : `Invalid field '${absent}' on 'account.move'`;
        return Response.json({ message }, { status: 500 });
      }
      return Response.json([{ id: 42, display_name: "[QA] Bill" }]);
    }
    return Response.json([]);
  });
  const server = createCapabilityRegistry(new OdooClient(8, 1024 * 1024, fetcher))
    .createServer({ ...requestContext(), profile: "accounting" });
  const client = new Client({ name: "field-compat-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  closers.push(async () => { await client.close(); await server.close(); });
  const count = (method: string) => calls.filter((call) => call.method === method).length;
  return { client, calls, count };
}

const invoice = (client: Client) => client.callTool({ name: "accounting_get_invoice_context", arguments: { move_id: 42 } });

describe("curated reads across Odoo releases", () => {
  it("answers without a field this Odoo lacks and says which one is missing", async () => {
    const { client, calls, count } = await connect({ missing: ["invoice_origin"] });
    const result = await invoice(client);
    expect(result.isError).not.toBe(true);
    const out = result.structuredContent as { warnings: string[]; data: { context: { invoice: Record<string, unknown> } } };
    expect(out.data.context.invoice).toMatchObject({ id: 42, display_name: "[QA] Bill" });
    expect(out.warnings).toEqual([expect.stringContaining("field 'invoice_origin' on account.move")]);
    const reads = calls.filter((call) => call.method === "account.move.read");
    expect(reads).toHaveLength(2);
    expect(reads[0]!.body.fields).toContain("invoice_origin");
    expect(reads[1]!.body.fields).not.toContain("invoice_origin");
    expect(reads[1]!.body.fields).toContain("amount_total");
    expect(count("account.move.fields_get")).toBe(1);
  });

  it("resolves two missing fields with one fields_get and one repeat", async () => {
    const { client, count } = await connect({ missing: ["invoice_origin", "payment_state"] });
    const result = await invoice(client);
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { warnings: string[] }).warnings)
      .toEqual([expect.stringContaining("fields 'payment_state', 'invoice_origin' on account.move")]);
    expect(count("account.move.read")).toBe(2);
    expect(count("account.move.fields_get")).toBe(1);
  });

  it("makes a single read and no warning when Odoo has every field", async () => {
    const { client, count } = await connect({});
    const result = await invoice(client);
    expect((result.structuredContent as { warnings: string[] }).warnings).toEqual([]);
    expect(count("account.move.read")).toBe(1);
    expect(count("account.move.fields_get")).toBe(0);
  });

  it("leaves the error to the caller when the caller chose the field", async () => {
    const { client, count } = await connect({ missing: ["invoice_origin"] });
    const result = await client.callTool({ name: "odoo_read_records", arguments: {
      model: "account.move", ids: [42], fields: ["invoice_origin"]
    } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Invalid field 'invoice_origin' on 'account.move'");
    expect(count("account.move.read")).toBe(1);
    expect(count("account.move.fields_get")).toBe(0);
  });

  it.each([
    ["a field the connector did not request", "Invalid field 'x_unrequested' on 'account.move'"],
    ["another model", "Invalid field 'invoice_origin' on 'res.partner'"],
    ["another error", "Access Denied while reading account.move"],
  ])("rethrows %s", async (_case, message) => {
    const { client, count } = await connect({ missing: ["invoice_origin"], error: () => message });
    const result = await invoice(client);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(message);
    expect(count("account.move.read")).toBe(1);
    expect(count("account.move.fields_get")).toBe(0);
  });

  it("rethrows when fields_get says Odoo has the rejected field", async () => {
    const { client, count } = await connect({ missing: ["invoice_origin"], declareAll: true });
    const result = await invoice(client);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Invalid field 'invoice_origin' on 'account.move'");
    expect(count("account.move.read")).toBe(1);
    expect(count("account.move.fields_get")).toBe(1);
  });

  it("does not loop: a repeat that fails again is surfaced after one fields_get", async () => {
    // fields_get reports only invoice_origin absent, but the repeat is refused for another missing field.
    const calls: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const method = String(input).split("/").slice(-2).join(".");
      const body = JSON.parse(String(init?.body));
      calls.push(method);
      if (method === "account.move.fields_get") return Response.json({ display_name: { type: "char" } });
      if (method === "account.move.read") {
        const rejected = body.fields.includes("invoice_origin") ? "invoice_origin" : "payment_state";
        return Response.json({ message: `Invalid field '${rejected}' on 'account.move'` }, { status: 500 });
      }
      return Response.json([]);
    });
    const server = createCapabilityRegistry(new OdooClient(8, 1024 * 1024, fetcher))
      .createServer({ ...requestContext(), profile: "accounting" });
    const client = new Client({ name: "field-compat-loop-test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    closers.push(async () => { await client.close(); await server.close(); });
    const result = await invoice(client);
    expect(result.isError).toBe(true);
    expect(calls.filter((method) => method === "account.move.read")).toHaveLength(2);
    expect(calls.filter((method) => method === "account.move.fields_get")).toHaveLength(1);
  });
});
