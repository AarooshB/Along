import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApprovalRequest } from "../src/api";
import { approvalDecisions, approvalKey, userEntry, type ChatEntry } from "../src/components/ChatPanel";

const first: ApprovalRequest = {
  proposalId: "a".repeat(64), token: "3".repeat(32), summary: "Order paper", expiresAt: "2027-01-01T12:30:00Z",
};
const second: ApprovalRequest = { ...first, proposalId: "b".repeat(64), token: "4".repeat(32) };
const proposals: ChatEntry = {
  id: "proposal", role: "assistant", content: "",
  proposals: { heading: "Review tasks", items: [first, second], note: "" },
};

test("typed decisions retire only the proposals identified by the receipt", () => {
  const numbered = userEntry("choice", "Approve the second one", [proposals]);
  const completed: ChatEntry = {
    id: "completed", role: "assistant", content: "Item 2 approved.", replyTo: numbered.id,
    approvalDecision: { state: "completed", number: 2, proposalIds: [approvalKey(second)] },
  };
  const missing: ChatEntry = {
    id: "missing", role: "assistant", content: "No pending action.",
    approvalDecision: { state: "missing", proposalIds: [] },
  };
  const states = approvalDecisions([proposals, numbered, completed, missing]);
  assert.equal(states.get(approvalKey(second)), "completed");
  assert.equal(states.has(approvalKey(first)), false);

  const cancelled: ChatEntry = {
    id: "cancelled", role: "assistant", content: "Canceled the remaining proposal.",
    approvalDecision: { state: "cancelled", proposalIds: [approvalKey(first)] },
  };
  assert.deepEqual(approvalDecisions([proposals, numbered, completed, cancelled, missing]), new Map([
    [approvalKey(second), "completed"], [approvalKey(first), "cancelled"],
  ]));
});

test("an exact code is absent from the transcript while its submitted proposal waits for a receipt", () => {
  for (const verb of ["Approve", "Cancel", "Deny", "Reject"]) {
    const request = userEntry("choice", `Please ${verb} ${first.token}.`, [proposals]);
    assert.equal(request.content, verb);
    assert.equal(JSON.stringify(request).includes(first.token), false);
    assert.equal(approvalDecisions([proposals, request], request.id).get(approvalKey(first)), "waiting");
    assert.equal(approvalDecisions([proposals, request], request.id).has(approvalKey(second)), false);
  }
});

test("a reply with an empty scoped receipt does not retire a proposal", () => {
  const request = userEntry("choice", `DENY ${first.token}`, [proposals]);
  const decision: ChatEntry = {
    id: "missing", role: "assistant", content: "No pending action.", replyTo: request.id,
    approvalDecision: { state: "missing", proposalIds: [] },
  };
  assert.equal(approvalDecisions([proposals, request, decision]).size, 0);
});
