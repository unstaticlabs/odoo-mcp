import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { createCapabilityRegistry } from "../../src/capabilities/index.js";
import { OdooClient } from "../../src/odoo/client.js";
import { AgentAccessSnapshotCache } from "../../src/runtime/agent_access_cache.js";
import type { RequestContext } from "../../src/runtime/context.js";

const origin = process.env.ODOO_INTEGRATION_ORIGIN;
const database = process.env.ODOO_INTEGRATION_DATABASE;
const apiKey = process.env.ODOO_INTEGRATION_API_KEY;
const live = Boolean(origin && database && apiKey);
const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map((close) => close()));
});

function context(profile: "default" | "advanced" = "default"): RequestContext {
  if (!origin || !database || !apiKey) throw new Error("Live Distribution test configuration is incomplete");
  return {
    requestId: crypto.randomUUID(),
    correlationId: crypto.randomUUID(),
    profile,
    principal: {
      targetId: "integration",
      publicOrigin: origin,
      internalOrigin: process.env.ODOO_INTEGRATION_INTERNAL_ORIGIN ?? origin,
      database,
      apiKey,
      authMode: "direct"
    }
  };
}

async function connected(profile: "default" | "advanced") {
  const odoo = new OdooClient();
  const requestContext = context(profile);
  const accessCache = new AgentAccessSnapshotCache(odoo);
  const snapshot = await accessCache.initialize(requestContext);
  requestContext.agentIdentity = snapshot.identity;
  requestContext.availableModules = snapshot.surface?.modules ?? null;
  requestContext.availablePublicMethods = snapshot.surface?.publicMethods ?? null;
  requestContext.availableModelAccess = snapshot.surface?.modelAccess ?? null;
  requestContext.touchAgentAccess = () => accessCache.touch(requestContext);
  requestContext.noteAgentAccessFailure = (error) => accessCache.noteAccessFailure(requestContext, error);
  const server = createCapabilityRegistry(odoo).createServer(requestContext);
  const client = new Client({ name: "distribution-integration-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closeCallbacks.push(async () => {
    await client.close();
    await server.close();
    await accessCache.close();
  });
  return client;
}

describe.skipIf(!live)("live USL Odoo Distribution", () => {
  it("authenticates to doc-bearer and exposes installed module metadata", async () => {
    const request = context();
    const document = await new OdooClient().fetchApiDocument<Record<string, unknown>>(request);
    expect(document).toBeTypeOf("object");
    expect(Array.isArray(document.modules)).toBe(true);
  }, 60_000);

  it("executes a bounded generic company read through MCP", async () => {
    const client = await connected("default");
    const result = await client.callTool({
      name: "odoo_search_records",
      arguments: {
        model: "res.company",
        domain: [],
        fields: ["name", "currency_id"],
        limit: 10,
        context: {}
      }
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ data: { records: expect.any(Array) } });
  }, 60_000);

  it("searches the native guide and classifies its full-page read correctly", async () => {
    const client = await connected("default");
    const tools = (await client.listTools()).tools;
    expect(tools.find(tool => tool.name === "docs_search")?.annotations?.readOnlyHint).toBe(true);
    const search = await client.callTool({ name: "docs_search", arguments: { query: "expense", lang: "en", limit: 3 } });
    expect(search.isError).not.toBe(true);
    const pages = (search.structuredContent as { data: { pages: Array<{ path: string; url: string }> } }).data.pages;
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.length).toBeLessThanOrEqual(3);
    expect(new URL(pages[0]!.url).origin).toBe(new URL(origin!).origin);
    expect(new URL(pages[0]!.url).pathname).toMatch(/^\/usl\/user-docs\//);
    const page = await client.callTool({ name: "odoo_call_method", arguments: {
      model: "usl.docs.guide", method: "read_page", kwargs: { path: pages[0]!.path }, context: {}
    } });
    expect(page.isError).not.toBe(true);
    expect(page.structuredContent).toMatchObject({ data: {
      execution: { mode: "read", outcome: "succeeded" },
      result: { schema: "usl-docs-page/v1", markdown: expect.any(String) }
    } });
  }, 60_000);

  it("returns the same native guide pages for short languages and locale aliases", async () => {
    const client = await connected("default");
    for (const { query, language, aliases } of [
      { query: "dépenses", language: "fr", aliases: ["fr_FR", "fr-FR"] },
      { query: "expense", language: "en", aliases: ["en_US", "en-US"] }
    ]) {
      const search = async (lang: string) => {
        const result = await client.callTool({ name: "docs_search", arguments: { query, lang, limit: 3 } });
        expect(result.isError).not.toBe(true);
        return (result.structuredContent as { data: { pages: Array<{ lang: string }> } }).data.pages;
      };
      const pages = await search(language);
      expect(pages.length).toBeGreaterThan(0);
      expect(pages.every(page => page.lang === language)).toBe(true);
      for (const alias of aliases) {
        expect(await search(alias)).toEqual(pages);
      }
    }
  }, 60_000);

  it("keeps the public-method substrate functional as a one-shot advanced tool", async () => {
    const client = await connected("advanced");
    const result = await client.callTool({
      name: "odoo_call_method",
      arguments: { model: "res.users", method: "context_get", kwargs: {}, context: {} }
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      data: {
        execution: { outcome: "succeeded" },
        result: { uid: expect.any(Number) }
      }
    });
  }, 60_000);

  it.skipIf(!process.env.ODOO_INTEGRATION_CHATTER_TASK_ID)("formats undeclared HTML through the live Agent chatter workflow", async () => {
    const taskId = Number(process.env.ODOO_INTEGRATION_CHATTER_TASK_ID);
    const client = await connected("default");
    const posted = await client.callTool({
      name: "odoo_post_message",
      arguments: {
        model: "project.task", id: taskId,
        body: "<p><strong>[QA] Review ready</strong></p><ul><li>Deadline corrected in place</li><li>History retained</li></ul>"
      }
    });
    expect(posted.isError).not.toBe(true);
    const read = await client.callTool({
      name: "odoo_search_records",
      arguments: {
        model: "mail.message", domain: [["model", "=", "project.task"], ["res_id", "=", taskId]],
        fields: ["body"], limit: 1, order: "id desc"
      }
    });
    expect(read.isError).not.toBe(true);
    expect(JSON.stringify(read.structuredContent)).toContain("<strong>[QA] Review ready</strong>");
    expect(JSON.stringify(read.structuredContent)).not.toContain("&lt;strong&gt;");
  }, 60_000);

  it.skipIf(process.env.ODOO_INTEGRATION_MUTATION_QA !== "1" || !process.env.ODOO_INTEGRATION_NOTE_TASK_ID)(
    "appends internal notes without native notifications while ordinary comments still notify",
    async () => {
      // This dedicated disposable task must have real subscribed followers.
      // The notifying control proves empty notification lists are meaningful.
      const taskId = Number(process.env.ODOO_INTEGRATION_NOTE_TASK_ID);
      const client = await connected("default");
      async function message(marker: string) {
        const result = await client.callTool({
          name: "odoo_search_records",
          arguments: {
            model: "mail.message",
            domain: [["model", "=", "project.task"], ["res_id", "=", taskId], ["body", "ilike", marker]],
            fields: ["body", "message_type", "notification_ids", "partner_ids", "subtype_id"], limit: 1, order: "id desc"
          }
        });
        expect(result.isError).not.toBe(true);
        const records = (result.structuredContent as { data: { records: Record<string, unknown>[] } }).data.records;
        expect(records).toHaveLength(1);
        return records[0]!;
      }
      const controlMarker = `[QA] Notifying control ${crypto.randomUUID()}`;
      const control = await client.callTool({
        name: "odoo_post_message",
        arguments: {
          model: "project.task", id: taskId, body: controlMarker, subtype: "mail.mt_comment",
          context: { mail_notify_force_send: false }
        }
      });
      expect(control.isError).not.toBe(true);
      const controlMessage = await message(controlMarker);
      expect(controlMessage.notification_ids).not.toHaveLength(0);
      expect(controlMessage.message_type).toBe("comment");

      for (const html of [false, true]) {
        const marker = `[QA] Internal note ${crypto.randomUUID()}`;
        const posted = await client.callTool({
          name: "odoo_add_internal_note",
          arguments: {
            model: "project.task", id: taskId,
            body: html ? `<p><strong>${marker}</strong></p>` : `${marker} <literal>`, body_is_html: html
          }
        });
        expect(posted.isError).not.toBe(true);
        const saved = await message(marker);
        expect(saved.notification_ids).toEqual([]);
        expect(saved.partner_ids).toEqual([]);
        expect(saved.body).toContain(html ? `<strong>${marker}</strong>` : "&lt;literal&gt;");
        const subtype = await client.callTool({
          name: "odoo_read_records",
          arguments: { model: "mail.message.subtype", ids: [(saved.subtype_id as [number, string])[0]], fields: ["internal"] }
        });
        expect(subtype.isError).not.toBe(true);
        expect(subtype.structuredContent).toMatchObject({ data: { records: [{ internal: true }] } });
      }
    }, 60_000
  );

});
