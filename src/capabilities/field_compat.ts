import { OdooClient, OdooError } from "../odoo/client.js";
import type { RequestContext } from "../runtime/context.js";

/**
 * The connector and Odoo are released independently. A field the connector
 * names in a curated read may not exist on this Odoo yet, and Odoo then rejects
 * the whole read. Odoo 19 words it as `Invalid field 'f' on 'm'` (read,
 * search_read and the web_read specification all reach `read`), `... in 'm'` or
 * `... on model 'm'` in other ORM paths.
 */
const INVALID_FIELD = /^Invalid field '([^']+)' (?:on|in) (?:model )?'([^']+)'$/;

interface CuratedReadKwargs extends Record<string, unknown> {
  fields: readonly string[];
  context?: Record<string, unknown>;
}

/**
 * Read with a field list the connector chose. If Odoo rejects exactly one of
 * those fields on this model, ask `fields_get` once which of them exist and
 * repeat the read once without the absent ones, adding a warning to `warnings`.
 * Any other error, and any failure of the repeat, reaches the caller unchanged.
 * Never use this for field names a caller supplied: that caller must see the error.
 */
export async function readCuratedFields<T = Record<string, unknown>[]>(
  client: OdooClient,
  context: RequestContext,
  model: string,
  method: "read" | "search_read",
  kwargs: CuratedReadKwargs,
  warnings: string[],
  signal?: AbortSignal
): Promise<T> {
  const read = (fields: readonly string[]) => client.call<T>(context, model, method, { ...kwargs, fields }, { signal });
  try {
    return await read(kwargs.fields);
  } catch (error) {
    if (!(error instanceof OdooError) || !["odoo_server_error", "invalid_request"].includes(error.code)) throw error;
    const [, rejected, rejectedModel] = INVALID_FIELD.exec(error.message) ?? [];
    if (!rejected || rejectedModel !== model || !kwargs.fields.includes(rejected)) throw error;
    const metadata = await client.call<Record<string, unknown>>(context, model, "fields_get", {
      allfields: kwargs.fields, attributes: ["type"], ...(kwargs.context ? { context: kwargs.context } : {})
    }, { signal });
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw error;
    const missing = kwargs.fields.filter(field => !Object.hasOwn(metadata, field));
    if (!missing.includes(rejected)) throw error;
    const result = await read(kwargs.fields.filter(field => !missing.includes(field)));
    warnings.push(`This Odoo release does not have ${missing.length === 1 ? "field" : "fields"} ${missing.map(field => `'${field}'`).join(", ")} on ${model}; ${missing.length === 1 ? "it is" : "they are"} omitted from this answer.`);
    return result;
  }
}
