import assert from "node:assert/strict";
import { test } from "node:test";
import { requestedEmail } from "../src/routes/websiteMessageAutomation.js";

test("account email changes require an explicit, unambiguous destination in the customer's request", () => {
  assert.equal(requestedEmail("Please update my account email to new@example.org."), "new@example.org");
  assert.equal(requestedEmail("I would like to change my email address to me+office@example.org. Thank you!"), "me+office@example.org");
  for (const body of [
    "Don't update my email to old@example.org.",
    "Can you check whether old@example.org is still my email?",
    "Please change my email to one@example.org or two@example.org.",
    "Please update my email to an invalid address.",
  ]) assert.equal(requestedEmail(body), null);
});
