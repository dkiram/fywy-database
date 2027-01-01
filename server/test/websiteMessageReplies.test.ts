import assert from "node:assert/strict";
import { test } from "node:test";
import { google } from "googleapis";
import { pool } from "../src/db.js";
import { replyToWebsiteMessage } from "../src/routes/websiteMessageReplies.js";

test("website replies use the support mailbox and record delivery once", async (t) => {
  const previous = process.env;
  process.env = { ...previous, GMAIL_CLIENT_ID: "test", GMAIL_CLIENT_SECRET: "test", GMAIL_REFRESH_TOKEN: "test" };
  t.after(() => { process.env = previous; });

  let acceptedBody: string | undefined;
  let sent = false;
  let providerCalls = 0;
  let providerFailure: number | undefined;
  t.mock.method(google, "gmail", () => ({
    users: { messages: { send: async ({ requestBody }, options) => {
      providerCalls += 1;
      assert.equal(options.retry, false);
      const mime = Buffer.from(requestBody.raw, "base64url").toString();
      assert.match(mime, /^From: Fywy Wireless <spc@fywycable\.com>\r\nTo: customer@example.com\r\n/);
      assert.doesNotMatch(mime, /Auto-Submitted:/);
      assert.equal(Buffer.from(mime.split("\r\n\r\n")[1], "base64").toString(), "Thanks for writing.");
      if (providerFailure) throw { response: { status: providerFailure } };
      return { data: { id: "test-provider-id" } };
    } } },
  }));
  t.mock.method(pool, "query", async (sql: string, values: unknown[]) => {
    if (sql.startsWith("SELECT email")) return { rowCount: 1, rows: [{ email: "customer@example.com" }] };
    if (sql.startsWith("INSERT")) {
      if (acceptedBody) return { rowCount: 0, rows: [] };
      assert.equal(values[3], "customer@example.com");
      acceptedBody = String(values[4]);
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("DELETE")) {
      acceptedBody = undefined;
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("WITH delivery")) {
      assert.equal(values[1], "test-provider-id");
      assert.match(sql, /SET status = 'replied'/);
      sent = true;
    }
    const rows = sent ? [{ status: "replied", sent_at: "today" }] : [];
    return { rowCount: rows.length, rows };
  });

  async function request() {
    const req = {
      params: { messageId: "1" },
      body: { requestId: "a".repeat(32), text: " Thanks for writing. ", recipient: "ignored@example.com" },
      session: { employee: { employeeId: 2 } },
    } as Parameters<typeof replyToWebsiteMessage>[0];
    let status = 200;
    const res = {
      status(code: number) { status = code; return this; },
      json() { return this; },
    } as Parameters<typeof replyToWebsiteMessage>[1];
    await replyToWebsiteMessage(req, res);
    return status;
  }

  providerFailure = 400;
  assert.equal(await request(), 502);
  assert.equal(sent, false);
  providerFailure = undefined;
  assert.equal(await request(), 201);
  assert.equal(await request(), 200);
  assert.equal(providerCalls, 2);
});
