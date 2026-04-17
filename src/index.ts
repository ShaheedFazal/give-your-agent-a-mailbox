import PostalMime from "postal-mime";
import { createMimeMessage } from "mimetext";
import { EmailMessage } from "cloudflare:email";

export interface Env {
  SEND_EMAIL: SendEmail;
  THREADS: KVNamespace;
  EMAILS: KVNamespace;
  ATTACHMENTS: R2Bucket;
  WEBHOOK_URL: string;
  WEBHOOK_TOKEN: string;
  SEND_TOKEN: string;
  AGENT_ADDRESS: string;
  FROM_ADDRESS: string;
  FROM_NAME: string;
}

interface SendBody {
  mailbox: string;
  subject: string;
  text?: string;
  html?: string;
  from_name?: string;
  in_reply_to?: string;
}

interface ThreadRecord {
  from: string;
  subject: string;
  references: string;
}

interface EmailRecord {
  messageId: string;
  mailbox: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  date: string;
  receivedAt: string;
  read: boolean;
  attachments: AttachmentMeta[];
}

interface AttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
  r2Key: string;
}

interface IndexEntry {
  id: string;
  from: string;
  subject: string;
  date: string;
  receivedAt: string;
  hasAttachments: boolean;
}

const EMAIL_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days
const THREAD_TTL_SECONDS = 60 * 60 * 24 * 30;
const MAX_INDEX_ENTRIES = 200;

// --- Helpers ---

function checkAuth(request: Request, env: Env): Response | null {
  const auth = request.headers.get("Authorization");
  if (!env.SEND_TOKEN || auth !== `Bearer ${env.SEND_TOKEN}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  return null;
}

/** Derive mailbox from an email address: "user@domain" → "user@domain" (lowercase). */
function toMailbox(address: string): string {
  return address.toLowerCase().trim();
}

/** Prefix a KV key with mailbox for isolation. */
function mailboxKey(mailbox: string, key: string): string {
  return `${mailbox}:${key}`;
}

/** Prefix an R2 key with mailbox for isolation. */
function mailboxR2Key(mailbox: string, messageId: string, filename: string): string {
  return `${mailbox}/${messageId}/${filename}`;
}

/** Maintain an ordered index of email IDs per mailbox. */
async function addToIndex(env: Env, mailbox: string, messageId: string, meta: Omit<IndexEntry, "id">) {
  const indexKey = mailboxKey(mailbox, "__index__");
  const raw = await env.EMAILS.get(indexKey);
  const index: IndexEntry[] = raw ? JSON.parse(raw) : [];
  index.unshift({ id: messageId, ...meta });
  if (index.length > MAX_INDEX_ENTRIES) index.length = MAX_INDEX_ENTRIES;
  await env.EMAILS.put(indexKey, JSON.stringify(index));
}

/** Get mailbox from request — query param or header. */
function getMailbox(request: Request, url: URL): string | null {
  return url.searchParams.get("mailbox") || request.headers.get("X-Mailbox") || null;
}

export default {
  async email(message, env, ctx) {
    const parser = new PostalMime();
    const raw = await new Response(message.raw).arrayBuffer();
    const parsed = await parser.parse(raw);

    const messageId =
      parsed.messageId || `<${crypto.randomUUID()}@cloudflare-email-agent>`;
    const mailbox = toMailbox(message.to);

    // Store thread info for reply threading (scoped by mailbox)
    if (parsed.messageId) {
      const references = Array.isArray(parsed.references)
        ? parsed.references.join(" ")
        : parsed.references || messageId;

      const threadRecord: ThreadRecord = {
        from: message.from,
        subject: parsed.subject || "",
        references,
      };
      ctx.waitUntil(
        env.THREADS.put(
          mailboxKey(mailbox, messageId),
          JSON.stringify(threadRecord),
          { expirationTtl: THREAD_TTL_SECONDS },
        ),
      );
    }

    // Upload attachments to R2 (scoped by mailbox)
    const attachments: AttachmentMeta[] = [];
    for (const att of parsed.attachments || []) {
      const filename = att.filename || `attachment-${crypto.randomUUID()}`;
      const r2Key = mailboxR2Key(mailbox, messageId, filename);
      const content = att.content instanceof ArrayBuffer
        ? new Uint8Array(att.content)
        : new TextEncoder().encode(String(att.content));

      await env.ATTACHMENTS.put(r2Key, content, {
        httpMetadata: { contentType: att.mimeType },
        customMetadata: { filename, messageId, mailbox },
      });

      attachments.push({
        filename,
        contentType: att.mimeType,
        size: content.length,
        r2Key,
      });
    }

    // Store full email in KV (scoped by mailbox)
    const emailRecord: EmailRecord = {
      messageId,
      mailbox,
      from: message.from,
      to: message.to,
      subject: parsed.subject || "",
      text: parsed.text || "",
      html: parsed.html || "",
      date: parsed.date || "",
      receivedAt: new Date().toISOString(),
      read: false,
      attachments,
    };

    const now = new Date().toISOString();

    await Promise.all([
      env.EMAILS.put(
        mailboxKey(mailbox, messageId),
        JSON.stringify(emailRecord),
        { expirationTtl: EMAIL_TTL_SECONDS },
      ),
      addToIndex(env, mailbox, messageId, {
        from: message.from,
        subject: parsed.subject || "",
        date: parsed.date || "",
        receivedAt: now,
        hasAttachments: attachments.length > 0,
      }),
    ]);

    // Forward to webhook (best-effort)
    if (env.WEBHOOK_URL && env.WEBHOOK_URL !== "https://example.com/placeholder") {
      ctx.waitUntil(
        fetch(env.WEBHOOK_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.WEBHOOK_TOKEN}`,
          },
          body: JSON.stringify({
            messageId,
            mailbox,
            from: message.from,
            to: message.to,
            subject: parsed.subject || "",
            text: parsed.text || "",
            date: parsed.date || "",
            hasAttachments: attachments.length > 0,
          }),
        }).catch((err) => console.error("webhook failed", err)),
      );
    }
  },

  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    // --- Health (no auth) ---
    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }

    // --- List emails (requires ?mailbox=) ---
    if (url.pathname === "/emails" && request.method === "GET") {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;

      const mailbox = getMailbox(request, url);
      if (!mailbox) {
        return Response.json(
          { ok: false, error: "mailbox parameter required (e.g. ?mailbox=agent@domain.com)" },
          { status: 400 },
        );
      }

      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 100);
      const offset = parseInt(url.searchParams.get("offset") || "0");

      const raw = await env.EMAILS.get(mailboxKey(mailbox, "__index__"));
      const index: IndexEntry[] = raw ? JSON.parse(raw) : [];
      const page = index.slice(offset, offset + limit);

      return Response.json({
        ok: true,
        mailbox,
        total: index.length,
        offset,
        limit,
        emails: page,
      });
    }

    // --- Read single email (requires ?mailbox=) ---
    if (url.pathname.match(/^\/email\/[^/]+$/) && request.method === "GET") {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;

      const mailbox = getMailbox(request, url);
      if (!mailbox) {
        return Response.json(
          { ok: false, error: "mailbox parameter required" },
          { status: 400 },
        );
      }

      const id = decodeURIComponent(url.pathname.split("/")[2]);
      const raw = await env.EMAILS.get(mailboxKey(mailbox, id));
      if (!raw) {
        return Response.json({ ok: false, error: "Email not found" }, { status: 404 });
      }

      const email = JSON.parse(raw) as EmailRecord;

      // Mark as read
      if (!email.read) {
        email.read = true;
        ctx.waitUntil(
          env.EMAILS.put(
            mailboxKey(mailbox, id),
            JSON.stringify(email),
            { expirationTtl: EMAIL_TTL_SECONDS },
          ),
        );
      }

      return Response.json({ ok: true, email });
    }

    // --- List attachments (requires ?mailbox=) ---
    if (url.pathname.match(/^\/email\/[^/]+\/attachments$/) && request.method === "GET") {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;

      const mailbox = getMailbox(request, url);
      if (!mailbox) {
        return Response.json(
          { ok: false, error: "mailbox parameter required" },
          { status: 400 },
        );
      }

      const id = decodeURIComponent(url.pathname.split("/")[2]);
      const raw = await env.EMAILS.get(mailboxKey(mailbox, id));
      if (!raw) {
        return Response.json({ ok: false, error: "Email not found" }, { status: 404 });
      }

      const email = JSON.parse(raw) as EmailRecord;
      return Response.json({
        ok: true,
        attachments: email.attachments.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          size: a.size,
        })),
      });
    }

    // --- Download attachment (requires ?mailbox=) ---
    if (url.pathname.match(/^\/email\/[^/]+\/attachment\/[^/]+$/) && request.method === "GET") {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;

      const mailbox = getMailbox(request, url);
      if (!mailbox) {
        return Response.json(
          { ok: false, error: "mailbox parameter required" },
          { status: 400 },
        );
      }

      const parts = url.pathname.split("/");
      const emailId = decodeURIComponent(parts[2]);
      const filename = decodeURIComponent(parts[4]);
      const r2Key = mailboxR2Key(mailbox, emailId, filename);

      const obj = await env.ATTACHMENTS.get(r2Key);
      if (!obj) {
        return Response.json({ ok: false, error: "Attachment not found" }, { status: 404 });
      }

      const headers = new Headers();
      headers.set("Content-Type", obj.httpMetadata?.contentType || "application/octet-stream");
      headers.set("Content-Disposition", `attachment; filename="${filename}"`);

      return new Response(obj.body, { headers });
    }

    // --- Send email (mailbox in body) ---
    if (url.pathname === "/send" && request.method === "POST") {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;

      let body: SendBody;
      try {
        body = (await request.json()) as SendBody;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      if (!body.mailbox) {
        return Response.json(
          { ok: false, error: "mailbox is required (e.g. agent@domain.com)" },
          { status: 400 },
        );
      }

      if (!body.subject || (!body.text && !body.html)) {
        return Response.json(
          { ok: false, error: "subject and text|html are required" },
          { status: 400 },
        );
      }

      const mailbox = toMailbox(body.mailbox);

      const msg = createMimeMessage();
      msg.setSender({ addr: mailbox, name: body.from_name || env.FROM_NAME || "Agent" });
      msg.setRecipient(env.AGENT_ADDRESS);
      msg.setSubject(body.subject);
      if (body.text) {
        msg.addMessage({ contentType: "text/plain", data: body.text });
      }
      if (body.html) {
        msg.addMessage({ contentType: "text/html", data: body.html });
      }

      if (body.in_reply_to) {
        const stored = await env.THREADS.get(mailboxKey(mailbox, body.in_reply_to));
        const refs = stored
          ? (JSON.parse(stored) as ThreadRecord).references
          : body.in_reply_to;
        msg.setHeader("In-Reply-To", body.in_reply_to);
        msg.setHeader(
          "References",
          `${refs} ${body.in_reply_to}`.trim().replace(/\s+/g, " "),
        );
      }

      const emailMessage = new EmailMessage(
        mailbox,
        env.AGENT_ADDRESS,
        msg.asRaw(),
      );

      try {
        await env.SEND_EMAIL.send(emailMessage);
      } catch (err) {
        console.error("send_email failed", err);
        return Response.json(
          { ok: false, error: String(err) },
          { status: 500 },
        );
      }

      return Response.json({ ok: true, mailbox });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
