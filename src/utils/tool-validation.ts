/**
 * Runtime validation helpers for tool arguments (WYREAI-703 review follow-up).
 *
 * The server forwards `request.params.arguments` without checking them against
 * each tool's inputSchema, so handlers validate with Zod before calling Atera.
 * Validation failures and vendor failures are raised as McpError so callers get
 * a typed MCP error instead of a plain isError result or raw vendor text.
 */
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * Build an InvalidParams McpError for a rejected tool argument.
 *
 * @param message - Human-readable reason the arguments are invalid.
 * @returns An McpError with code `ErrorCode.InvalidParams` (-32602).
 */
export function invalidParams(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message);
}

/** Parse tool arguments with a Zod schema or throw an InvalidParams McpError. */
export function parseArgs<T extends z.ZodType>(
  schema: T,
  args: unknown,
  toolName: string
): z.infer<T> {
  const result = schema.safeParse(args ?? {});
  if (!result.success) {
    const details = result.error.issues
      .map((issue) =>
        issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message
      )
      .join("; ");
    throw invalidParams(`${toolName}: invalid arguments: ${details}`);
  }
  return result.data;
}

/** Positive integer id or page number. */
export const positiveInt = (description: string) =>
  z.number().int().positive().describe(description);

/** Page size: positive integer, at most 50 (Atera's documented maximum). */
export const pageSize = z
  .number()
  .int()
  .positive()
  .max(50)
  .describe("Number of items per page (default: 50, max: 50)");

function readStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as { statusCode?: unknown; status?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : e.status;
  return typeof status === "number" && status > 0 ? status : undefined;
}

/**
 * Map a vendor (Atera) failure to an McpError, keeping the HTTP status in the
 * message. Existing McpErrors pass through unchanged.
 */
export function toMcpError(error: unknown, context: string): McpError {
  if (error instanceof McpError) return error;
  const status = readStatus(error);
  const message = error instanceof Error ? error.message : String(error);
  const suffix = status ? ` (Atera HTTP ${status})` : "";
  let code: ErrorCode;
  switch (status) {
    case 400:
    case 422:
      code = ErrorCode.InvalidParams;
      break;
    case 401:
    case 403:
    case 404:
      // No dedicated auth/not-found code exists in JSON-RPC; InvalidRequest is
      // the closest standard code and the status stays in the message.
      code = ErrorCode.InvalidRequest;
      break;
    default:
      code = ErrorCode.InternalError;
  }
  return new McpError(code, `${context} failed${suffix}: ${message}`);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function validCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

function validOffset(offset: string): boolean {
  if (offset === "Z") return true;
  const h = Number(offset.slice(1, 3));
  const min = Number(offset.slice(4, 6));
  return h <= 23 && min <= 59; // sign is fixed by the regex
}

/**
 * Work date: `YYYY-MM-DD`, or an ISO 8601 date-time with an explicit `Z` or
 * numeric offset. Other formats that Date.parse accepts are rejected.
 */
export function isIsoWorkDate(value: string): boolean {
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    return validCalendarDate(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
  }
  return isIsoTimestamp(value);
}

/**
 * Work-hours timestamp: ISO 8601 date-time with an explicit `Z` or numeric
 * offset, so comparisons never depend on the server's local timezone.
 */
export function isIsoTimestamp(value: string): boolean {
  const m = DATE_TIME_WITH_OFFSET.exec(value);
  if (!m) return false;
  const [, y, mo, d, h, min, s, offset] = m;
  if (!validCalendarDate(Number(y), Number(mo), Number(d))) return false;
  if (Number(h) > 23 || Number(min) > 59 || (s !== undefined && Number(s) > 59)) return false;
  return validOffset(offset);
}
