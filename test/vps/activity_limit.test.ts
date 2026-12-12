import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { ActivityContextOutputSchema, InvoiceContextOutputSchema } from "../../src/capabilities/semantic.js";
import { OdooClient } from "../../src/odoo/client.js";
import { requestContext } from "./fixtures.js";

const messages = [{ id: 8, body: "<p>Latest update</p>" }, { id: 7, body: "<p>Earlier update</p>" }];
const activities = Array.from({ length: 21 }, (_, i) => ({ id: i + 1, summary: `Follow up ${i + 1}` }));

async function call(name: string, args: Record<string, unknown>, model: string, count = 2, messageCount = 1) {
  const activityLimits: number[] = [];
  const chatterLimits: number[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url.endsWith("/mail.activity/search_read")) {
      activityLimits.push(body.limit);
      return Response.json(activities.slice(0, count).slice(0, body.limit));
    }
    if (url.endsWith("/mail.message/search_read")) {
      chatterLimits.push(body.limit);
      return Response.json(messages.slice(0, messageCount).slice(0, body.limit));
    }
    if (url.endsWith(`/${model}/read`)) {
      return Response.json([{ id: 42, display_name: "Record", depend_on_ids: [], move_type: "out_invoice" }]);
    }
    if (url.endsWith("/account.move.line/search_read")) return Response.json([]);
    throw new Error("Unexpected fixture request");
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
    expect(result.isError).not.toBe(true);
    const { data } = result.structuredContent as { data: { context?: Record<string, unknown> } };
    return { data, activityLimits, chatterLimits };
  } finally {
    await client.close();
    await server.close();
  }
}

describe.each([
  { name: "projects_get_task_context", model: "project.task", id: { task_id: 42 } },
  { name: "accounting_get_invoice_context", model: "account.move", id: { move_id: 42 } }
])("$name", ({ name, model, id }) => {
  it.each([0, 2, 20, 21])("bounds %i activities independently of a one-message thread", async (count) => {
    const { data, activityLimits, chatterLimits } = await call(name, { ...id, chatter_limit: 1 }, model, count);
    expect(activityLimits).toEqual([21]);
    expect(chatterLimits).toEqual([1]);
    expect(data.context?.messages).toEqual([messages[0]]);
    expect(data.context?.activities).toEqual(activities.slice(0, Math.min(count, 20)));
    expect(data.context?.activities_truncated).toBe(count > 20);
  });

  it.each([1, 2])("truncates activities independently with chatter_limit=%i", async (chatter_limit) => {
    const { data, activityLimits, chatterLimits } = await call(name, { ...id, activity_limit: 1, chatter_limit }, model, 2, 2);
    expect(activityLimits).toEqual([2]);
    expect(chatterLimits).toEqual([chatter_limit]);
    expect(data.context?.activities).toEqual([activities[0]]);
    expect(data.context?.activities_truncated).toBe(true);
    expect(data.context?.messages).toEqual(messages.slice(0, chatter_limit));
  });
});

it("flags a truncated contact activity list", async () => {
  const { data } = await call("contacts_get_partner_context", { partner_id: 42, activity_limit: 1 }, "res.partner");
  expect(data.context?.activities).toEqual([activities[0]]);
  expect(data.context?.activities_truncated).toBe(true);
});

it("flags truncation on the record activity list", async () => {
  const { data } = await call("activities_list_for_record", { model: "project.task", id: 42, limit: 1 }, "project.task");
  expect(data).toMatchObject({ activities: [activities[0]], activities_truncated: true });
});

it.each([
  { kind: "task or contact", schema: ActivityContextOutputSchema },
  { kind: "invoice", schema: InvoiceContextOutputSchema }
])("requires a boolean flag on a $kind activity read", ({ schema }) => {
  expect(schema.safeParse({ context: { activities: [] } }).success).toBe(false);
  expect(schema.safeParse({ context: { activities: [], activities_truncated: "false" } }).success).toBe(false);
});
