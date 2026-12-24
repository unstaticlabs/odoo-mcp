import { createHash } from "node:crypto";
import { z } from "zod";
import { CapabilityInputError } from "../runtime/envelope.js";

const MODEL_PATTERN = /^[A-Za-z_][A-Za-z0-9_.]{0,254}$/;
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;
const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;

export const ModelNameSchema = z.string().regex(MODEL_PATTERN, "Invalid Odoo model name");
export const FieldNameSchema = z.string().regex(FIELD_PATTERN, "Invalid Odoo field name");
export const MethodNameSchema = z.string().regex(METHOD_PATTERN, "Invalid public Odoo method name");
export const PositiveIdSchema = z.number().int().positive();
export const FieldsSchema = z.array(FieldNameSchema).max(100);
export const OdooContextSchema = z.record(z.string().min(1).max(128), z.unknown()).default({});

const FIELD_PATH_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

// Odoo evaluates a domain in prefix (Polish) notation. Typing the leaf and the
// connective separately lets a malformed filter fail here, with a message the
// caller can act on, instead of surfacing as an opaque Odoo error.
export const DomainOperatorSchema = z.enum([
  "=", "!=", ">", ">=", "<", "<=", "=?",
  "like", "not like", "=like", "ilike", "not ilike", "=ilike",
  "in", "not in", "child_of", "parent_of", "any", "not any"
]);
export const DomainConnectiveSchema = z.enum(["&", "|", "!"]);
const DomainFieldPathSchema = z.string().max(255).regex(FIELD_PATH_PATTERN, "Invalid Odoo field path");
const DomainLeafSchema = z.tuple([DomainFieldPathSchema, DomainOperatorSchema, z.unknown()]);
// Odoo's own TRUE_LEAF/FALSE_LEAF constants, which carry an integer where a
// field path would otherwise sit.
const DomainConstantSchema = z.tuple([z.union([z.literal(0), z.literal(1)]), z.literal("="), z.literal(1)]);
const DomainTermSchema = z.union([DomainConnectiveSchema, DomainConstantSchema, DomainLeafSchema]);

function inspectJson(value: unknown, depth: number, state: { keys: number }): void {
  if (depth > 8) throw new Error("JSON may not exceed 8 levels of nesting");
  if (Array.isArray(value)) {
    for (const item of value) inspectJson(item, depth + 1, state);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    state.keys++;
    if (state.keys > 200) throw new Error("JSON may not contain more than 200 object keys");
    if (key.length > 128) throw new Error("JSON keys may not exceed 128 characters");
    inspectJson(item, depth + 1, state);
  }
}

/** Ceiling on the serialized JSON arguments of one Odoo call, in UTF-8 bytes. */
export const MAX_JSON_ARGUMENT_BYTES = 256 * 1024;

// Tool descriptions carry the limit so a caller can size a payload before it
// sends one. Descriptions stay outside the schema-token budget.
export const JSON_TEXT_LIMIT_NOTE =
  `The JSON sent to Odoo may not exceed ${MAX_JSON_ARGUMENT_BYTES} UTF-8 bytes (256 KiB) in total; a non-ASCII character counts as 2 to 4 bytes.`;
export const JSON_FILE_LIMIT_NOTE =
  `${JSON_TEXT_LIMIT_NOTE} Base64 counts at its encoded size, so a file fits only up to about 190 KiB.`;

const OVERSIZED_JSON_RECOVERY =
  "This request was not sent to Odoo. For records or text, send fewer records or shorter values per call; ids, context and field names count too. "
  + "For a file, use a tool your profile lists: projects_attach_file accepts up to 512 KiB of file content on a project task, and "
  + "documents_attach_source_evidence accepts a file reference up to 20 MiB on an expense or accounting entry. "
  + "If neither fits, send a smaller file or ask a person to upload it in Odoo.";
export const OVERSIZED_METADATA_RECOVERY =
  "This request was not sent to Odoo. The file is within its own limit; shorten the other arguments, usually context.";

export function assertBoundedJson(
  value: unknown,
  bytes = MAX_JSON_ARGUMENT_BYTES,
  recovery = OVERSIZED_JSON_RECOVERY
): void {
  inspectJson(value, 0, { keys: 0 });
  const received = Buffer.byteLength(JSON.stringify(value));
  if (received > bytes) {
    throw new CapabilityInputError(
      "JSON_TOO_LARGE",
      `JSON is ${received} bytes, which exceeds the ${bytes}-byte limit. `
      + "The limit counts UTF-8 bytes of the serialized JSON, so base64 counts at its encoded size, not its decoded size.",
      recovery
    );
  }
}

export function assertBoundedDomain(domain: unknown): asserts domain is unknown[] {
  if (!Array.isArray(domain)) throw new Error("domain must be an Odoo domain array");
  let nodes = 0;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8) throw new Error("domain may not exceed 8 levels of nesting");
    nodes++;
    if (nodes > 200) throw new Error("domain may not exceed 200 nodes");
    if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
  };
  visit(domain, 0);
  assertBoundedJson(domain);
}

// Mirrors Odoo's `expression.normalize_domain` arity walk: `&` and `|` each
// consume two following expressions, `!` consumes one, and leftover top-level
// expressions are implicitly AND-ed. A connective left without enough operands
// is the most common malformed-domain error and is silent until Odoo rejects it.
export function assertDomainStructure(domain: readonly unknown[]): void {
  if (domain.length === 0) return;
  let expected = 1;
  for (const term of domain) {
    if (expected === 0) expected = 1;
    if (term === "&" || term === "|") expected += 1;
    else if (term !== "!") expected -= 1;
  }
  if (expected !== 0) {
    throw new Error(
      "domain is malformed: every \"&\" and \"|\" needs two following conditions and \"!\" needs one. "
      + "Odoo reads domains in prefix notation, so [\"|\", [\"a\", \"=\", 1], [\"b\", \"=\", 2]] means a OR b."
    );
  }
}

export const DomainSchema = z.array(DomainTermSchema)
  .max(200)
  .superRefine((domain, ctx) => {
    for (const assertion of [() => assertBoundedDomain(domain), () => assertDomainStructure(domain)]) {
      try {
        assertion();
      } catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
  })
  .default([]);

// Odoo's read specification, as consumed by web_search_read, web_read and
// web_save: a map of field name to an options node. A bare `{}` returns the
// field's raw value (a many2one comes back as its id); `fields` requests a
// nested read of a relational field. An x2many limit bounds field expansion.
const SPECIFICATION_MAX_DEPTH = 4;
type SpecificationNode = {
  fields?: Record<string, SpecificationNode>;
  limit?: number;
  order?: string;
};
const SpecificationNodeSchema: z.ZodType<SpecificationNode> = z.lazy(() => z.object({
  fields: z.record(FieldNameSchema, SpecificationNodeSchema).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  order: z.string().min(1).max(300).optional()
}).strict());

function specificationDepth(node: SpecificationNode): number {
  const children = Object.values(node.fields ?? {});
  return children.length === 0 ? 1 : 1 + Math.max(...children.map(specificationDepth));
}

export const SpecificationSchema = z.record(FieldNameSchema, SpecificationNodeSchema)
  .superRefine((specification, ctx) => {
    if (Object.keys(specification).length === 0) {
      ctx.addIssue({ code: "custom", message: "specification must name at least one field" });
      return;
    }
    const depth = Math.max(...Object.values(specification).map(specificationDepth));
    if (depth > SPECIFICATION_MAX_DEPTH) {
      ctx.addIssue({ code: "custom", message: `specification may not nest deeper than ${SPECIFICATION_MAX_DEPTH} relations` });
      return;
    }
    try {
      assertBoundedJson(specification);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
    }
  });

export type Specification = z.infer<typeof SpecificationSchema>;

// A page cursor is either an offset or, when the query is ordered by id alone,
// the last id seen. Keyset paging cannot skip or repeat rows when records are
// inserted or deleted between pages; offset paging can. Both are bound to the
// query fingerprint so a cursor is never replayed against a different query.
export type PageCursor = { kind: "offset"; offset: number } | { kind: "keyset"; after: number };

interface CursorPayload {
  offset?: number;
  after?: number;
  fingerprint: string;
}

const KEYSET_ORDER = /^\s*id\s+(asc|desc)\s*$/i;

/** The keyset direction for an order clause, or undefined when it must page by offset. */
export function keysetDirection(order: string): "asc" | "desc" | undefined {
  const match = KEYSET_ORDER.exec(order);
  return match ? (match[1]!.toLowerCase() as "asc" | "desc") : undefined;
}

export function encodePageCursor(cursor: PageCursor, fingerprint: string): string {
  const payload: CursorPayload = cursor.kind === "offset"
    ? { offset: cursor.offset, fingerprint }
    : { after: cursor.after, fingerprint };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePageCursor(value: string | undefined, fingerprint: string): PageCursor {
  if (!value) return { kind: "offset", offset: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("cursor is malformed");
  }
  const cursor = z.object({
    offset: z.number().int().nonnegative().max(10_000_000).optional(),
    after: z.number().int().positive().optional(),
    fingerprint: z.string()
  }).strict().parse(parsed);
  if (cursor.fingerprint !== fingerprint) throw new Error("cursor does not match this query");
  if (cursor.after !== undefined) return { kind: "keyset", after: cursor.after };
  return { kind: "offset", offset: cursor.offset ?? 0 };
}

export function queryFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 24);
}

export function encodeCursor(offset: number, fingerprint: string): string {
  return encodePageCursor({ kind: "offset", offset }, fingerprint);
}

export function decodeCursor(value: string | undefined, fingerprint: string): number {
  const cursor = decodePageCursor(value, fingerprint);
  if (cursor.kind !== "offset") throw new Error("cursor does not match this query");
  return cursor.offset;
}

export function attributedContext(
  requested: Record<string, unknown> | undefined,
  correlationId: string
): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(requested ?? {})) {
    if (!key.startsWith("usl_")) context[key] = value;
  }
  context.usl_agent_origin = "odoo-mcp";
  context.usl_correlation_id = correlationId;
  assertBoundedJson(context);
  return context;
}

// The Odoo context keys that decide which records a call can even see. They are
// still accepted inside `context`, but naming them makes company scope, language
// and archived-record visibility part of the contract instead of folklore.
export const CallScopeShape = {
  company_ids: z.array(PositiveIdSchema).min(1).max(50).optional(),
  lang: z.string().max(35).regex(/^[a-z]{2,3}(?:_[A-Z]{2})?(?:@[A-Za-z]+)?$/, "Invalid Odoo language code").optional(),
  active_test: z.boolean().optional()
} as const;

export interface CallScopeInput {
  company_ids?: readonly number[];
  lang?: string;
  active_test?: boolean;
  context?: Record<string, unknown>;
}

const SCOPE_CONTEXT_KEYS = {
  company_ids: "allowed_company_ids",
  lang: "lang",
  active_test: "active_test"
} as const;

export interface ResolvedCallScope {
  context: Record<string, unknown>;
  warnings: string[];
}

/**
 * Merge the named scope parameters over the free-form context, then apply
 * connector attribution. A named parameter wins over the same key supplied
 * inside `context`, and the override is reported rather than applied silently.
 */
export function resolveCallScope(input: CallScopeInput, correlationId: string): ResolvedCallScope {
  const context = attributedContext(input.context, correlationId);
  const warnings: string[] = [];
  for (const [parameter, key] of Object.entries(SCOPE_CONTEXT_KEYS) as [keyof typeof SCOPE_CONTEXT_KEYS, string][]) {
    const value = input[parameter];
    if (value === undefined) continue;
    if (key in context) {
      warnings.push(`The ${parameter} parameter overrode context.${key}; the named parameter is authoritative.`);
    }
    context[key] = parameter === "company_ids" ? [...(value as readonly number[])] : value;
  }
  assertBoundedJson(context);
  return { context, warnings };
}

const RELATIONAL_COMMAND_KEYS = ["clear", "set", "delete", "unlink", "update", "create", "link"] as const;
type RelationalCommandKey = (typeof RELATIONAL_COMMAND_KEYS)[number];

const RelationalCommandsSchema = z.object({
  clear: z.literal(true).optional(),
  set: z.array(PositiveIdSchema).max(1000).optional(),
  delete: z.array(PositiveIdSchema).max(1000).optional(),
  unlink: z.array(PositiveIdSchema).max(1000).optional(),
  update: z.array(z.object({
    id: PositiveIdSchema,
    values: z.record(z.string(), z.unknown())
  }).strict()).max(100).optional(),
  create: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
  link: z.array(PositiveIdSchema).max(1000).optional()
}).strict();

// Odoo command codes, in the order the lowered list applies them.
const RELATIONAL_COMMAND_CODES: Record<RelationalCommandKey, number> = {
  clear: 5, set: 6, delete: 2, unlink: 3, update: 1, create: 0, link: 4
};

function isRelationalCommandObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => (RELATIONAL_COMMAND_KEYS as readonly string[]).includes(key));
}

function lowerRelationalCommands(field: string, value: unknown): unknown[] {
  const parsed = RelationalCommandsSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `${field} looks like a relational command object but is malformed: ${parsed.error.issues[0]?.message ?? "invalid"}. `
      + "Use {link|unlink|delete|set: [ids]}, {create: [values]}, {update: [{id, values}]} or {clear: true}."
    );
  }
  const commands = parsed.data;
  if (commands.clear && commands.set) {
    throw new Error(`${field} may not combine "clear" with "set"; "set" already replaces the whole relation.`);
  }
  const lowered: unknown[] = [];
  for (const key of RELATIONAL_COMMAND_KEYS) {
    const code = RELATIONAL_COMMAND_CODES[key];
    if (key === "clear") {
      if (commands.clear) lowered.push([code, 0, 0]);
    } else if (key === "set") {
      if (commands.set) lowered.push([code, 0, [...commands.set]]);
    } else if (key === "update") {
      for (const entry of commands.update ?? []) lowered.push([code, entry.id, entry.values]);
    } else if (key === "create") {
      for (const entry of commands.create ?? []) lowered.push([code, 0, entry]);
    } else {
      for (const id of commands[key] ?? []) lowered.push([code, id, 0]);
    }
  }
  if (lowered.length === 0) throw new Error(`${field} specified no relational command`);
  return lowered;
}

function isExplicitCommandList(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) =>
    Array.isArray(item) && Number.isInteger(item[0]) && (item[0] as number) >= 0 && (item[0] as number) <= 6
  );
}

function normalizeExplicitCommands(field: string, value: readonly unknown[]): unknown[] {
  return value.map((item) => {
    const tuple = item as unknown[];
    if (tuple.length < 2 || tuple.length > 3) {
      throw new Error(`${field} contains an Odoo command tuple of length ${tuple.length}; expected (code, id) or (code, id, values).`);
    }
    const [code, id, payload] = tuple;
    if (!Number.isInteger(id) || (id as number) < 0) {
      throw new Error(`${field} contains an Odoo command with a non-identifier second element.`);
    }
    return [code, id, tuple.length === 3 ? payload : 0];
  });
}

/**
 * Accept relational values either as raw Odoo command tuples or as a named form,
 * and lower the named form to the tuples Odoo expects. x2many commands are the
 * most error-prone part of writing through the ORM; naming them lets a mistake
 * fail here with a specific message instead of writing the wrong relation.
 */
export function normalizeWriteValues(values: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(values)) {
    normalized[field] = isRelationalCommandObject(value)
      ? lowerRelationalCommands(field, value)
      : isExplicitCommandList(value)
        ? normalizeExplicitCommands(field, value)
        : value;
  }
  return normalized;
}

/*
 * The rich-text escaping contract, shared by every write path that accepts a
 * body: the flag chooses who escapes. With the flag false the server escapes
 * the text; with the flag true the caller sends raw HTML.
 */
const REAL_TAG_PATTERN = /<\/?[a-zA-Z!][^<>]*>/;
const ESCAPED_TAG_PATTERN = /&lt;\/?[a-zA-Z][^<>]*?&gt;/;

export const HTML_FLAG_CONTRACT =
  "false: the server escapes the text and turns newlines into <br>, so tags and & show as characters. "
  + "true: the server stores the string as raw HTML; the caller must not escape it, and newlines collapse unless it writes <br>. "
  + "Omit only for plain text: a value carrying HTML tags with no explicit flag is refused rather than escaped, "
  + "because an Agent identity cannot repair the mangled record afterwards. Markdown is never rendered in either mode.";

export function htmlBodyContract(flagField: string): string {
  return `Rich text. ${flagField} states who escapes it, and is required once this holds HTML tags.`;
}

/*
 * Tags an agent actually reaches for when it means formatting. The captured
 * name is matched against this set rather than any tag-shaped text, so that
 * prose keeps working: `a < b`, `R&D <5%`, `Call HYPERION <before arrival>`
 * and `<someone@example.test>` are plain text, not undeclared markup.
 */
const MARKUP_TAGS: ReadonlySet<string> = new Set([
  "a", "b", "blockquote", "br", "code", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "i", "img", "li", "ol", "p", "pre", "small", "span", "strong", "sub", "sup",
  "table", "tbody", "td", "th", "thead", "tr", "u", "ul"
]);
const TAG_CANDIDATE = /<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^<>]*)?\/?>/g;
const MARKDOWN_SIGNALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\*\*[^\n*]+\*\*/, "**bold**"],
  [/(?:^|\n)[ \t]{0,3}#{1,6}[ \t]+\S/, "# heading"],
  [/(?:^|\n)[ \t]{0,3}[-*+][ \t]+\S/, "- bullet"],
  [/(?:^|\n)[ \t]{0,3}\d+\.[ \t]+\S/, "1. list"],
  [/\[[^\]\n]+\]\([^\s)]+\)/, "[label](url)"],
  [/`[^`\n]+`/, "`code`"]
];

/** The first recognised HTML tag in the value, verbatim, or null. */
export function detectedMarkupTag(value: string): string | null {
  for (const match of value.matchAll(TAG_CANDIDATE)) {
    if (MARKUP_TAGS.has(match[1]!.toLowerCase())) return match[0];
  }
  return null;
}

/** A label for the first Markdown construct in the value, or null. */
export function detectedMarkdown(value: string): string | null {
  for (const [pattern, label] of MARKDOWN_SIGNALS) {
    if (pattern.test(value)) return label;
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function unescapeHtml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function plaintextToHtml(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

export function plaintextToParagraphHtml(value: string): string {
  return `<p>${plaintextToHtml(value)}</p>`;
}

export interface RichTextBody {
  html: string;
  warnings: string[];
}

/**
 * Resolve one rich-text field to the HTML that Odoo stores.
 *
 * Three ways to get this wrong, and none of them fails on its own:
 *
 * - Chatter opts into recognized HTML detection when the flag is omitted.
 *   Other write paths require an explicit markup declaration.
 * - HTML with the flag omitted is escaped, so the record shows `<p>` and
 *   `<strong>` as characters. That write is refused here rather than stored,
 *   because it succeeds silently and an Agent identity has no write access to
 *   `mail.message` to repair it. An explicit `false` is still honoured: the
 *   caller has read the flag and asked for literal tags.
 * - Escaped HTML *with* the flag set stores visible markup too. That body is
 *   decoded and the decode reported.
 * - Markdown renders in neither mode, and plain text sent as HTML loses its
 *   line breaks. Both are warned about rather than refused.
 */
export function richTextHtml(options: {
  value: string;
  isHtml: boolean | undefined;
  field: string;
  flagField: string;
  plaintext?: (value: string) => string;
  autoDetectHtml?: boolean;
}): RichTextBody {
  const { value, field, flagField } = options;
  const isHtml = options.isHtml ?? (options.autoDetectHtml
    ? Boolean(detectedMarkupTag(value) || detectedMarkupTag(unescapeHtml(value)))
    : undefined);
  const warnings: string[] = [];
  const markdown = detectedMarkdown(value);
  if (markdown) {
    warnings.push(
      `${field} contains Markdown (${markdown}), which Odoo renders in neither mode; it is stored and shown verbatim. Send HTML with ${flagField}: true to format the record.`
    );
  }

  if (isHtml === undefined) {
    const tag = detectedMarkupTag(value);
    if (tag) {
      throw new CapabilityInputError(
        "markup_declaration_required",
        `${field} contains HTML markup (${tag}) but ${flagField} was not set, so nothing was written. `
          + `Odoo stores this field as HTML: set ${flagField}: true to keep the markup as formatting, `
          + `or ${flagField}: false to store the tags as literal text.`,
        `Resend the call with ${flagField} set. Use true when the tags are meant to format the record, `
          + `false when they are meant to be read as characters. Escaping silently would leave a record `
          + `an Agent identity cannot repair.`
      );
    }
  }

  if (!isHtml) {
    return { html: (options.plaintext ?? plaintextToHtml)(value), warnings };
  }
  if (REAL_TAG_PATTERN.test(value) || !ESCAPED_TAG_PATTERN.test(value)) {
    if (!detectedMarkupTag(value) && /\r?\n/.test(value)) {
      warnings.push(
        `${field} was sent with ${flagField}: true but carries no HTML tags, so its line breaks collapse into one run of text. Write <br> or block tags, or send it with ${flagField}: false.`
      );
    }
    return { html: value, warnings };
  }
  warnings.push(
    `${field} arrived with ${flagField}: true, but it held escaped HTML entities and no HTML tag. Odoo would have shown that markup as visible text, so the entities were decoded before the write. Send raw HTML when ${flagField} is true, or plain text with ${flagField} false.`
  );
  return { html: unescapeHtml(value), warnings };
}
