#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const WORKER_URL = process.env.WORKER_URL;
const SEND_TOKEN = process.env.SEND_TOKEN;
const MAILBOX = process.env.MAILBOX;

if (!WORKER_URL || !SEND_TOKEN || !MAILBOX) {
  console.error(
    "Missing required env vars: WORKER_URL, SEND_TOKEN, and MAILBOX must be set.",
  );
  process.exit(1);
}

const authHeaders = {
  Authorization: `Bearer ${SEND_TOKEN}`,
  "Content-Type": "application/json",
  "X-Mailbox": MAILBOX,
};

async function workerFetch(path: string, init?: RequestInit) {
  // Append mailbox to query params for GET requests
  const separator = path.includes("?") ? "&" : "?";
  const fullPath = init?.method === "POST" ? path : `${path}${separator}mailbox=${encodeURIComponent(MAILBOX!)}`;
  return fetch(`${WORKER_URL}${fullPath}`, {
    ...init,
    headers: { ...authHeaders, ...init?.headers },
  });
}

const server = new McpServer({
  name: "cloudflare-email",
  version: "0.3.0",
});

// --- Send email ---
server.tool(
  "send_email",
  "Send an email to the user via the Cloudflare Email Worker. Use this when you need to notify the user, send summaries, reports, or any information via email.",
  {
    subject: z.string().describe("Email subject line"),
    text: z.string().optional().describe("Plain text body (provide at least text or html)"),
    html: z.string().optional().describe("HTML body (provide at least text or html)"),
    from_name: z.string().optional().describe("Override sender display name"),
    in_reply_to: z.string().optional().describe("Message-ID of a previous email to thread this reply under"),
  },
  async ({ subject, text, html, from_name, in_reply_to }) => {
    if (!text && !html) {
      return {
        content: [{ type: "text" as const, text: "Error: provide at least one of text or html body." }],
        isError: true,
      };
    }

    const body: Record<string, string> = { mailbox: MAILBOX, subject };
    if (text) body.text = text;
    if (html) body.html = html;
    if (from_name) body.from_name = from_name;
    if (in_reply_to) body.in_reply_to = in_reply_to;

    try {
      const res = await workerFetch("/send", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) {
        return {
          content: [{ type: "text" as const, text: `Email send failed (${res.status}): ${data.error || "unknown error"}` }],
          isError: true,
        };
      }
      return { content: [{ type: "text" as const, text: `Email sent successfully from ${MAILBOX}. Subject: "${subject}"` }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Email send error: ${String(err)}` }], isError: true };
    }
  },
);

// --- List emails ---
server.tool(
  "list_emails",
  "List recent emails received in this agent's mailbox. Returns sender, subject, date, and whether it has attachments.",
  {
    limit: z.number().optional().default(20).describe("Number of emails to return (max 100)"),
    offset: z.number().optional().default(0).describe("Offset for pagination"),
  },
  async ({ limit, offset }) => {
    try {
      const res = await workerFetch(`/emails?limit=${limit}&offset=${offset}`);
      const data = (await res.json()) as {
        ok: boolean;
        mailbox: string;
        total: number;
        emails: Array<{ id: string; from: string; subject: string; date: string; receivedAt: string; hasAttachments: boolean }>;
        error?: string;
      };

      if (!res.ok || !data.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to list emails: ${data.error || res.status}` }],
          isError: true,
        };
      }

      if (data.emails.length === 0) {
        return { content: [{ type: "text" as const, text: `No emails found in mailbox ${MAILBOX}.` }] };
      }

      const lines = data.emails.map(
        (e, i) =>
          `${offset + i + 1}. From: ${e.from}\n   Subject: ${e.subject}\n   Date: ${e.date || e.receivedAt}${e.hasAttachments ? "\n   Attachments: yes" : ""}\n   ID: ${e.id}`,
      );

      return {
        content: [{
          type: "text" as const,
          text: `Mailbox: ${MAILBOX}\n${data.total} total emails. Showing ${offset + 1}-${offset + data.emails.length}:\n\n${lines.join("\n\n")}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Error listing emails: ${String(err)}` }], isError: true };
    }
  },
);

// --- Read email ---
server.tool(
  "read_email",
  "Read the full content of a specific email by its Message-ID. Returns the sender, subject, date, body text, and attachment list.",
  {
    message_id: z.string().describe("The Message-ID of the email to read (from list_emails)"),
  },
  async ({ message_id }) => {
    try {
      const res = await workerFetch(`/email/${encodeURIComponent(message_id)}`);
      const data = (await res.json()) as { ok: boolean; email?: any; error?: string };

      if (!res.ok || !data.ok || !data.email) {
        return {
          content: [{ type: "text" as const, text: `Email not found: ${data.error || res.status}` }],
          isError: true,
        };
      }

      const e = data.email;
      const attachmentList = e.attachments?.length
        ? `\nAttachments:\n${e.attachments.map((a: any) => `  - ${a.filename} (${a.contentType}, ${Math.round(a.size / 1024)}KB)`).join("\n")}`
        : "";

      return {
        content: [{
          type: "text" as const,
          text: `From: ${e.from}\nTo: ${e.to}\nSubject: ${e.subject}\nDate: ${e.date}\nMessage-ID: ${e.messageId}\n${attachmentList}\n\n---\n\n${e.text || "(no plain text body - HTML only)"}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Error reading email: ${String(err)}` }], isError: true };
    }
  },
);

// --- Get attachment ---
server.tool(
  "get_attachment",
  "Download an email attachment. Returns text content directly for text-based files, image data for images, or base64 for binary files.",
  {
    message_id: z.string().describe("The Message-ID of the email"),
    filename: z.string().describe("The filename of the attachment to download"),
  },
  async ({ message_id, filename }) => {
    try {
      const res = await workerFetch(
        `/email/${encodeURIComponent(message_id)}/attachment/${encodeURIComponent(filename)}`,
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: "unknown" })) as { error: string };
        return {
          content: [{ type: "text" as const, text: `Attachment not found: ${errData.error || res.status}` }],
          isError: true,
        };
      }

      const contentType = res.headers.get("Content-Type") || "application/octet-stream";
      const buf = await res.arrayBuffer();
      const sizeKB = Math.round(buf.byteLength / 1024);

      // Text-based files: return decoded text
      if (contentType.startsWith("text/") || contentType.includes("json") || contentType.includes("xml") || contentType.includes("csv")) {
        const text = new TextDecoder().decode(buf);
        return {
          content: [{ type: "text" as const, text: `Attachment: ${filename} (${contentType}, ${sizeKB}KB)\n\n${text}` }],
        };
      }

      // Images: return as image content block
      if (contentType.startsWith("image/")) {
        const base64 = Buffer.from(buf).toString("base64");
        return {
          content: [
            { type: "text" as const, text: `Attachment: ${filename} (${contentType}, ${sizeKB}KB)` },
            { type: "image" as const, data: base64, mimeType: contentType },
          ],
        };
      }

      // Binary: return base64
      const base64 = Buffer.from(buf).toString("base64");
      return {
        content: [{
          type: "text" as const,
          text: `Attachment: ${filename} (${contentType}, ${sizeKB}KB)\nBase64 encoded (${base64.length} chars):\n${base64}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Error downloading attachment: ${String(err)}` }], isError: true };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP server failed:", err);
  process.exit(1);
});
