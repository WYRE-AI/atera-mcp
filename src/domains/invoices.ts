/**
 * Invoices domain tools for Atera MCP Server (read-only)
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getClient } from "../utils/client.js";
import {
  pageSize,
  parseArgs,
  positiveInt,
  toMcpError,
} from "../utils/tool-validation.js";

/**
 * Invoice domain tool definitions (read-only): `atera_invoices_list` and
 * `atera_invoices_get`. Registered with the server's tool list.
 */
export const invoiceTools: Tool[] = [
  {
    name: "atera_invoices_list",
    description:
      "List Atera invoices (number, customer, contract, amount, status, due and paid dates). Use it to check what has been billed before or after logging time.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "number", description: "Page number (1-indexed, default: 1)" },
        itemsInPage: {
          type: "number",
          description: "Number of items per page (default: 50, max: 50)",
        },
      },
    },
  },
  {
    name: "atera_invoices_get",
    description: "Get one Atera invoice by its ID.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "number", description: "The invoice ID (required)" },
      },
      required: ["invoiceId"],
    },
  },
];

const listInvoicesSchema = z.object({
  page: positiveInt("Page number (1-indexed, default: 1)").optional(),
  itemsInPage: pageSize.optional(),
});

const getInvoiceSchema = z.object({
  invoiceId: positiveInt("The invoice ID"),
});

/**
 * Dispatch an invoice tool call by name.
 *
 * Arguments are validated with Zod before calling Atera, and vendor failures
 * are rethrown through `toMcpError` so the Atera HTTP status reaches the caller.
 *
 * @param name - Invoice tool name to run.
 * @param args - Raw tool arguments from the MCP request.
 * @returns The MCP tool result; an unknown tool name returns an isError result.
 */
export async function handleInvoiceTool(
  name: string,
  args: Record<string, unknown>
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const client = await getClient();

  switch (name) {
    case "atera_invoices_list": {
      const { page, itemsInPage } = parseArgs(listInvoicesSchema, args, "atera_invoices_list");
      try {
        const response = await client.billing.listInvoices({ page, itemsInPage });
        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      } catch (error) {
        throw toMcpError(error, "Listing Atera invoices");
      }
    }

    case "atera_invoices_get": {
      const { invoiceId } = parseArgs(getInvoiceSchema, args, "atera_invoices_get");
      try {
        const invoice = await client.billing.getInvoice(invoiceId);
        return {
          content: [{ type: "text", text: JSON.stringify(invoice, null, 2) }],
        };
      } catch (error) {
        throw toMcpError(error, `Getting Atera invoice ${invoiceId}`);
      }
    }

    default:
      return {
        content: [{ type: "text", text: `Unknown invoice tool: ${name}` }],
        isError: true,
      };
  }
}
