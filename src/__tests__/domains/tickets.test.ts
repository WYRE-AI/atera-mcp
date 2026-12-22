/**
 * Tests for the tickets domain tool handlers
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ticketTools, handleTicketTool } from "../../domains/tickets.js";

// Mock the client utility
const mockClient = {
  tickets: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    listComments: vi.fn(),
    createComment: vi.fn(),
    listWorkHours: vi.fn(),
    createWorkHours: vi.fn(),
  },
};

vi.mock("../../utils/client.js", () => ({
  getClient: vi.fn().mockResolvedValue({
    tickets: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      listComments: vi.fn(),
      createComment: vi.fn(),
    },
  }),
}));

describe("tickets domain", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { getClient } = await import("../../utils/client.js");
    vi.mocked(getClient).mockResolvedValue(
      mockClient as unknown as Awaited<ReturnType<typeof getClient>>
    );
  });

  describe("ticketTools", () => {
    it("should export seven ticket tools", () => {
      expect(ticketTools).toHaveLength(7);
    });

    it("should have atera_tickets_list tool with filter options", () => {
      const listTool = ticketTools.find((t) => t.name === "atera_tickets_list");
      expect(listTool).toBeDefined();
      expect(listTool?.inputSchema.properties).toHaveProperty("page");
      expect(listTool?.inputSchema.properties).toHaveProperty("itemsInPage");
      expect(listTool?.inputSchema.properties).toHaveProperty("ticketStatus");
      expect(listTool?.inputSchema.properties).toHaveProperty("customerId");
      expect(listTool?.inputSchema.properties).toHaveProperty("technicianId");
      expect(listTool?.inputSchema.properties).toHaveProperty("dateFrom");
      expect(listTool?.inputSchema.properties).toHaveProperty("dateTo");
    });

    it("should have atera_tickets_get tool with required ticketId", () => {
      const getTool = ticketTools.find((t) => t.name === "atera_tickets_get");
      expect(getTool).toBeDefined();
      expect(getTool?.inputSchema.properties).toHaveProperty("ticketId");
      expect(getTool?.inputSchema.required).toContain("ticketId");
    });

    it("should have atera_tickets_create tool with required TicketTitle", () => {
      const createTool = ticketTools.find(
        (t) => t.name === "atera_tickets_create"
      );
      expect(createTool).toBeDefined();
      expect(createTool?.inputSchema.properties).toHaveProperty("TicketTitle");
      expect(createTool?.inputSchema.required).toContain("TicketTitle");
    });

    it("should have atera_tickets_add_comment tool with required ticketId and comment", () => {
      const commentTool = ticketTools.find(
        (t) => t.name === "atera_tickets_add_comment"
      );
      expect(commentTool).toBeDefined();
      expect(commentTool?.inputSchema.properties).toHaveProperty("ticketId");
      expect(commentTool?.inputSchema.properties).toHaveProperty("comment");
      expect(commentTool?.inputSchema.properties).toHaveProperty("isInternal");
      expect(commentTool?.inputSchema.required).toContain("ticketId");
      expect(commentTool?.inputSchema.required).toContain("comment");
    });

    it("should have atera_tickets_update tool with required ticketId", () => {
      const updateTool = ticketTools.find(
        (t) => t.name === "atera_tickets_update"
      );
      expect(updateTool).toBeDefined();
      expect(updateTool?.inputSchema.properties).toHaveProperty("ticketId");
      expect(updateTool?.inputSchema.required).toContain("ticketId");
    });
  });

  describe("handleTicketTool", () => {
    describe("atera_tickets_list", () => {
      it("should call client.tickets.list with all filter params", async () => {
        const mockResponse = { items: [], totalPages: 1, page: 1 };
        mockClient.tickets.list.mockResolvedValue(mockResponse);

        const result = await handleTicketTool("atera_tickets_list", {
          page: 1,
          itemsInPage: 25,
          ticketStatus: "Open",
          customerId: 123,
          technicianId: 456,
          dateFrom: "2024-01-01",
          dateTo: "2024-12-31",
        });

        expect(mockClient.tickets.list).toHaveBeenCalledWith({
          page: 1,
          itemsInPage: 25,
          ticketStatus: "Open",
          customerId: 123,
          technicianId: 456,
          dateFrom: "2024-01-01",
          dateTo: "2024-12-31",
        });
        expect(result.isError).toBeUndefined();
      });

      it("should call client.tickets.list with minimal params", async () => {
        const mockResponse = { items: [], totalPages: 1, page: 1 };
        mockClient.tickets.list.mockResolvedValue(mockResponse);

        await handleTicketTool("atera_tickets_list", {});

        expect(mockClient.tickets.list).toHaveBeenCalledWith({
          page: undefined,
          itemsInPage: undefined,
          ticketStatus: undefined,
          customerId: undefined,
          technicianId: undefined,
          dateFrom: undefined,
          dateTo: undefined,
        });
      });
    });

    describe("atera_tickets_get", () => {
      it("should call client.tickets.get with ticketId, returning a text summary and structuredContent", async () => {
        const mockTicket = {
          TicketID: 789,
          TicketTitle: "Server Down",
          TicketStatus: "Open",
        };
        mockClient.tickets.get.mockResolvedValue(mockTicket);
        mockClient.tickets.listComments.mockResolvedValue({
          totalItemCount: 0,
          page: 1,
          itemsInPage: 0,
          totalPages: 1,
          prevLink: null,
          nextLink: null,
          items: [],
        });

        const result = await handleTicketTool("atera_tickets_get", {
          ticketId: 789,
        });

        expect(mockClient.tickets.get).toHaveBeenCalledWith(789);
        // content is a short human-readable summary, not a JSON dump.
        expect(result.content[0].text).not.toMatch(/^[{[]/);
        expect(result.content[0].text).toContain("Server Down");
        expect(result.content[0].text).toContain("Open");
        expect(result.structuredContent?.TicketID).toBe(789);
        expect(result.isError).toBeUndefined();

        // SEP-1865: structuredContent carries the full _card payload the
        // ui:// ticket card renders from.
        const card = result.structuredContent?._card as {
          id?: number;
          title?: string;
          status?: string;
          comments?: unknown[];
        };
        expect(card.id).toBe(789);
        expect(card.title).toBe("Server Down");
        expect(card.status).toBe("Open");
        expect(card.comments).toEqual([]);
      });
    });

    describe("atera_tickets_create", () => {
      it("should call client.tickets.create with full ticket data", async () => {
        const mockTicket = { TicketID: 999, TicketTitle: "New Issue" };
        mockClient.tickets.create.mockResolvedValue(mockTicket);

        const ticketData = {
          TicketTitle: "New Issue",
          CustomerID: 123,
          TicketPriority: "High",
          TicketStatus: "Open",
          Description: "Something is broken",
        };

        const result = await handleTicketTool(
          "atera_tickets_create",
          ticketData
        );

        expect(mockClient.tickets.create).toHaveBeenCalledWith(ticketData);
        expect(result.content[0].text).toContain("New Issue");
        expect(result.isError).toBeUndefined();
      });

      it("should call client.tickets.create with minimal data", async () => {
        const mockTicket = { TicketID: 1000, TicketTitle: "Minimal Ticket" };
        mockClient.tickets.create.mockResolvedValue(mockTicket);

        const result = await handleTicketTool("atera_tickets_create", {
          TicketTitle: "Minimal Ticket",
        });

        expect(mockClient.tickets.create).toHaveBeenCalledWith({
          TicketTitle: "Minimal Ticket",
        });
        expect(result.isError).toBeUndefined();
      });
    });

    describe("atera_tickets_update", () => {
      it("should call client.tickets.update with ticketId and update data", async () => {
        const mockTicket = {
          TicketID: 789,
          TicketTitle: "Updated Title",
          TicketStatus: "Resolved",
        };
        mockClient.tickets.update.mockResolvedValue(mockTicket);

        const result = await handleTicketTool("atera_tickets_update", {
          ticketId: 789,
          TicketTitle: "Updated Title",
          TicketStatus: "Resolved",
        });

        expect(mockClient.tickets.update).toHaveBeenCalledWith(789, {
          TicketTitle: "Updated Title",
          TicketStatus: "Resolved",
        });
        expect(result.content[0].text).toContain("Resolved");
        expect(result.isError).toBeUndefined();
      });

      it("should call client.tickets.update with only ticketId", async () => {
        const mockTicket = { TicketID: 789 };
        mockClient.tickets.update.mockResolvedValue(mockTicket);

        await handleTicketTool("atera_tickets_update", {
          ticketId: 789,
        });

        expect(mockClient.tickets.update).toHaveBeenCalledWith(789, {});
      });
    });

    describe("atera_tickets_add_comment", () => {
      it("should default to an internal-only comment", async () => {
        const mockComment = { CommentID: 1, TicketID: 789, Comment: "Checked logs" };
        mockClient.tickets.createComment.mockResolvedValue(mockComment);

        const result = await handleTicketTool("atera_tickets_add_comment", {
          ticketId: 789,
          comment: "Checked logs",
        });

        expect(mockClient.tickets.createComment).toHaveBeenCalledWith(789, {
          Comment: "Checked logs",
          IsInternal: true,
        });
        expect(result.isError).toBeUndefined();
      });

      it("should pass isInternal: false through when explicitly set", async () => {
        mockClient.tickets.createComment.mockResolvedValue({ CommentID: 2 });

        await handleTicketTool("atera_tickets_add_comment", {
          ticketId: 789,
          comment: "Update for the customer",
          isInternal: false,
        });

        expect(mockClient.tickets.createComment).toHaveBeenCalledWith(789, {
          Comment: "Update for the customer",
          IsInternal: false,
        });
      });
    });

    describe("unknown tool", () => {
      it("should return error for unknown ticket tool", async () => {
        const result = await handleTicketTool("atera_tickets_unknown", {});

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Unknown ticket tool");
      });
    });
  });

  describe("work hours (WYREAI-703)", () => {
    const valid = {
      ticketId: 5,
      technicianContactId: 3,
      date: "2026-11-20",
      startTime: "2026-11-20T09:00:00Z",
      endTime: "2026-11-20T09:30:00Z",
      description: "Reset password",
      isBillable: true,
    };

    it("exposes list and log tools with required fields", () => {
      const log = ticketTools.find((t) => t.name === "atera_tickets_log_work_hours");
      expect(log?.inputSchema.required).toEqual([
        "ticketId",
        "technicianContactId",
        "date",
        "startTime",
        "endTime",
      ]);
      expect(ticketTools.some((t) => t.name === "atera_tickets_list_work_hours")).toBe(true);
    });

    it("logs work hours with Atera's field names", async () => {
      mockClient.tickets.createWorkHours.mockResolvedValue({ WorkHoursID: 1 });
      const result = await handleTicketTool("atera_tickets_log_work_hours", valid);
      expect(result.isError).toBeUndefined();
      expect(mockClient.tickets.createWorkHours).toHaveBeenCalledWith(5, {
        TechnicianContactID: 3,
        Date: "2026-11-20",
        StartTime: "2026-11-20T09:00:00Z",
        EndTime: "2026-11-20T09:30:00Z",
        Description: "Reset password",
        IsBillable: true,
      });
    });

    it("rejects an end time that is not after the start", async () => {
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", {
          ...valid,
          endTime: valid.startTime,
        })
      ).rejects.toThrow(/endTime must be after startTime/);
      expect(mockClient.tickets.createWorkHours).not.toHaveBeenCalled();
    });

    it("rejects missing or malformed fields before calling Atera", async () => {
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", { ticketId: 5 })
      ).rejects.toThrow(/required|invalid/);
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", {
          ...valid,
          startTime: "not a time",
        })
      ).rejects.toThrow(/startTime/);
      // Non-ISO formats that Date.parse would accept are rejected.
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", {
          ...valid,
          date: "Fri, 20 Nov 2026 00:00:00 GMT",
        })
      ).rejects.toThrow(/date/);
      // Offset-free timestamps are rejected so the result never depends on the host timezone.
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", {
          ...valid,
          startTime: "2026-11-20T09:00:00",
        })
      ).rejects.toThrow(/startTime/);
      await expect(
        handleTicketTool("atera_tickets_log_work_hours", { ...valid, isBillable: "false" })
      ).rejects.toThrow(/isBillable/);
      await expect(
        handleTicketTool("atera_tickets_list_work_hours", { ticketId: 5, page: {} })
      ).rejects.toThrow(/page/);
      expect(mockClient.tickets.createWorkHours).not.toHaveBeenCalled();
    });

    it("lists work hours with paging", async () => {
      mockClient.tickets.listWorkHours.mockResolvedValue({ items: [] });
      const result = await handleTicketTool("atera_tickets_list_work_hours", {
        ticketId: 5,
        page: 2,
      });
      expect(result.isError).toBeUndefined();
      expect(mockClient.tickets.listWorkHours).toHaveBeenCalledWith(5, {
        page: 2,
        itemsInPage: undefined,
      });
    });
  });
});
