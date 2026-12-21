import { createHash } from "node:crypto";
import { z } from "zod";
import { FieldNameSchema } from "../odoo/schemas.js";

/**
 * A host bounds a whole tool result, not one field: OpenClaw cuts a dynamic tool
 * result at 16,000 to 64,000 weighted characters and leaves JSON that no longer
 * parses. A long char, text or html value is therefore read in pages, on the
 * contract of the document text pages (`offset`, `limit`, `next_offset`,
 * `has_more`, `total_characters`).
 *
 * Offsets count Unicode code points, as Odoo's Python strings do, so a page
 * never splits a surrogate pair. `limit` bounds the page as it travels: the
 * JSON-escaped length of `content`, in the UTF-16 units a JavaScript host
 * measures. Quotes, newlines and control characters grow when escaped, so a
 * page can hold fewer than `limit` code points. The default leaves the whole
 * result under OpenClaw's smallest budget for Latin-script text; a host that
 * weighs CJK characters more heavily needs a smaller limit.
 */
export const TEXT_PAGE_DEFAULT_LIMIT = 12_000;
export const TEXT_PAGE_MAX_LIMIT = 48_000;
// The longest escape of one code point (`\u001f`, or a lone surrogate) is six
// units, so a page of at least this size always moves forward.
export const TEXT_PAGE_MIN_LIMIT = 1_000;
// Each page reads the whole value again. Its Odoo response may exceed the
// ordinary read cap, since paging exists for values too long to pass at once,
// but stays bounded, as the original-file read is.
export const TEXT_PAGE_VALUE_BYTES = 8 * 1024 * 1024;
// A code point takes at least one byte, so a value that fits that response has
// fewer code points than it has bytes: every next_offset stays acceptable.
export const TEXT_PAGE_MAX_OFFSET = TEXT_PAGE_VALUE_BYTES;

export const TextPageInputSchema = z.object({
  field: FieldNameSchema,
  offset: z.number().int().min(0).max(TEXT_PAGE_MAX_OFFSET).default(0),
  limit: z.number().int().min(TEXT_PAGE_MIN_LIMIT).max(TEXT_PAGE_MAX_LIMIT).default(TEXT_PAGE_DEFAULT_LIMIT)
}).strict();

// Plain numbers keep the advertised schema short; the values are integers.
export const TextPageSchema = z.object({
  content: z.string(),
  offset: z.number(),
  next_offset: z.union([z.number(), z.literal(false)]),
  has_more: z.boolean(),
  total_characters: z.number(),
  sha256: z.string()
}).strict();

export type TextPage = z.infer<typeof TextPageSchema>;

function codePointEnd(value: string, index: number): number {
  const unit = value.charCodeAt(index);
  if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
    const next = value.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return index + 2;
  }
  return index + 1;
}

/** Length of one code point once JSON.stringify has escaped it. */
function escapedLength(value: string, start: number, end: number): number {
  if (end - start === 2) return 2;
  const unit = value.charCodeAt(start);
  if (unit === 0x22 || unit === 0x5c) return 2;
  if (unit === 0x08 || unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d) return 2;
  if (unit < 0x20) return 6;
  // A lone surrogate is escaped as `\udxxx` by a well-formed JSON.stringify.
  if (unit >= 0xd800 && unit <= 0xdfff) return 6;
  return 1;
}

/**
 * Cut the page of `value` that starts at code point `offset` and whose escaped
 * length stays within `limit`. `sha256` digests the whole value, so a caller
 * can tell that it changed between two pages.
 */
export function textPage(value: string, offset: number, limit: number): TextPage {
  let index = 0;
  let position = 0;
  while (index < value.length && position < offset) {
    index = codePointEnd(value, index);
    position += 1;
  }
  const start = index;
  let used = 0;
  while (index < value.length) {
    const end = codePointEnd(value, index);
    const cost = escapedLength(value, index, end);
    if (used + cost > limit) break;
    used += cost;
    index = end;
    position += 1;
  }
  const pageEnd = index;
  const nextOffset = position;
  let total = position;
  while (index < value.length) {
    index = codePointEnd(value, index);
    total += 1;
  }
  const hasMore = pageEnd < value.length;
  return {
    content: value.slice(start, pageEnd),
    offset,
    next_offset: hasMore ? nextOffset : false,
    has_more: hasMore,
    total_characters: total,
    sha256: createHash("sha256").update(value, "utf8").digest("hex")
  };
}
