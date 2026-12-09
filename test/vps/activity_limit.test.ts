import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { OdooClient } from "../../src/odoo/client.js";
import { requestContext } from "./fixtures.js";

const ACTIVITIES = [{ id: 1, summary: "first" }, { id: 2, summary: "second" }];

async function call(name: string, args: Record<string, unknown>, model: string) {
  const activityLimits: number[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url.endsWith("/fields_get")) {
      return Response.json(Object.fromEntries((body.allfields as string[]).map((field) => [field, { type: "char" }])));
    }
    if (url.endsWith("/mail.activity/search_read")) {
      activityLimits.push(body.limit);
      return Response.json(ACTIVITIES.slice(0, body.limit));
    }
    if (url.endsWith(`/${model}/read`)) return Response.json([{ id: 42, display_name: "Record", depend_on_ids: [], move_type: "out_invoice" }]);
    return Response.json([]);
  });
  const server = createCapabilityRegistry(new OdooClient(8, 1024 * 1024, fetcher)).createServer({
    ...requestContext(), profile: "default", availableModules: new Set(["base", "api_doc", "mail", "project", "usl_project", "contacts", "account"]),
  });
  const client = new Client({ name: "activity-limit-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  try {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return { data: (result.structuredContent as { data: Record<string, any> }).data, activityLimits };
  } finally {
    await client.close(); await server.close();
  }
}

describe("task context activities are bounded independently of chatter", () => {
  it("returns every activity when chatter_limit is lower than their count", async () => {
    const { data } = await call("projects_get_task_context", { task_id: 42, chatter_limit: 1 }, "project.task");
    expect(data.context.activities).toEqual(ACTIVITIES);
    expect(data.context.activities_truncated).toBe(false);
  });

  it("reports truncation when activity_limit is smaller than the count", async () => {
    const { data } = await call("projects_get_task_context", { task_id: 42, activity_limit: 1 }, "project.task");
    expect(data.context.activities).toEqual([ACTIVITIES[0]]);
    expect(data.context.activities_truncated).toBe(true);
  });

  it("applies the same independence to invoices", async () => {
    const { data } = await call("accounting_get_invoice_context", { move_id: 42, chatter_limit: 1 }, "account.move");
    expect(data.context.activities).toEqual(ACTIVITIES);
    expect(data.context.activities_truncated).toBe(false);
  });

  it("flags truncation on the record activity list", async () => {
    const { data } = await call("activities_list_for_record", { model: "project.task", id: 42, limit: 1 }, "project.task");
    expect(data.activities).toEqual([ACTIVITIES[0]]);
    expect(data.activities_truncated).toBe(true);
  });
});
