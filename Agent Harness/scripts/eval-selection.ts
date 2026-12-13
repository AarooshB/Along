/**
 * Held-out tool-selection eval (deterministic, no model).
 *
 * Runs each request through the real harness with a stub LLM and records which tools the first
 * model request would have been offered. Cases were written before looking at the ranker's
 * output. `dev` cases may be used to tune selection; `test` cases are only measured, so the
 * test score is the honest estimate of how selection generalizes to new phrasings.
 *
 *   npx tsx scripts/eval-selection.ts [--split dev|test|all] [--json out.json] [--verbose]
 */
import { writeFileSync } from "node:fs";
import { config } from "../server/src/config";
import type { LLMClient, LLMRequest, LLMResponse } from "../server/src/harness/types";
import { MockEmailProvider } from "../server/src/business/email";
import { testRuntime, type TestRuntime } from "../server/tests/helpers";

type Split = "dev" | "test" | "holdout" | "holdout2";
interface Case {
  id: string;
  split: Split;
  user?: string;
  text: string;
  /** Every group must have at least one of its tools offered. */
  need?: string[][];
  /** None of these may be offered. */
  forbid?: string[];
  /** Expect no business tool at all (acknowledgements, general knowledge). */
  noBusiness?: boolean;
}

const M = "crunch-manager";
const CASES: Case[] = [
  // Spreadsheet reads
  { id: "S01", split: "dev", text: "How much did we bring in last month?", need: [["sheet_query"]] },
  { id: "S02", split: "test", text: "Which families still owe us money?", need: [["sheet_query"]] },
  { id: "S03", split: "dev", text: "What's the average session price in the tracker?", need: [["sheet_query"]] },
  { id: "S04", split: "test", text: "Pull up the student list and tell me who's in 10th grade", need: [["sheet_query"]] },
  { id: "S05", split: "test", user: "retail-manager", text: "Can you tally up November sales?", need: [["sheet_query"]] },
  { id: "S06", split: "dev", text: "who hasn't paid yet", need: [["sheet_query"]] },
  { id: "S07", split: "test", text: "Give me the totals by tutor from the sessions log", need: [["sheet_query"]] },
  { id: "S08", split: "dev", user: "cafe-manager", text: "What were our sales last week?", need: [["sheet_query"]] },
  { id: "S09", split: "test", text: "how many hours did each tutor bill this month", need: [["sheet_query"]] },
  { id: "S10", split: "dev", text: "Compare earnings for September, October and November", need: [["sheet_query"]] },
  // Spreadsheet writes
  { id: "W01", split: "dev", text: "Add Priya Shah to the student tracker, grade 9, paid", need: [["sheet_append"]] },
  { id: "W02", split: "test", text: "Put a new row in the payments log for the Lee family, $120", need: [["sheet_append"]] },
  { id: "W03", split: "dev", text: "Make me a spreadsheet listing this week's tutoring sessions", need: [["sheet_create"]] },
  { id: "W04", split: "test", user: "retail-manager", text: "Start a new tracker for inventory counts", need: [["sheet_create"]] },
  { id: "W05", split: "dev", text: "Change Marco's balance to 0 in the payments sheet", need: [["sheet_update"]] },
  { id: "W06", split: "test", text: "Export the student tracker as a CSV", need: [["sheet_export"]] },
  { id: "W07", split: "dev", text: "Graph revenue by month", need: [["sheet_chart"]] },
  { id: "W08", split: "test", text: "Log a $60 payment from the Okafor family in our payments sheet", need: [["sheet_append"]] },
  { id: "W09", split: "test", user: "retail-manager", text: "Add the new supplier, Northwind, to the vendor sheet", need: [["sheet_append"]] },
  // Documents
  { id: "D01", split: "dev", text: "Write up a one-pager for new parents explaining how sessions work", need: [["create_document"]] },
  { id: "D02", split: "test", text: "Put together a PDF report of this week's sessions", need: [["create_document"]] },
  { id: "D03", split: "dev", text: "Draft an SOP for closing the center at night", need: [["create_document"]] },
  { id: "D04", split: "test", text: "I need an invoice for the Garcia family for 4 sessions", need: [["create_document"]] },
  { id: "D05", split: "dev", text: "Can you make a quick handout for new tutors?", need: [["create_document"]] },
  { id: "D06", split: "test", text: "Turn these meeting notes into a doc: we agreed to open at 9 on Saturdays and hire one more tutor", need: [["create_document"]] },
  { id: "D07", split: "test", user: "cafe-manager", text: "Create a Word document with our opening checklist", need: [["create_document"]] },
  { id: "D08", split: "dev", text: "Prepare a proposal for the school district's after-school program", need: [["create_document"]] },
  // Files
  { id: "F01", split: "dev", text: "What does the employee handbook say about sick days?", need: [["file_search", "file_read"]] },
  { id: "F02", split: "test", text: "Look through the files I uploaded for the lease terms", need: [["file_search", "file_read", "file_list"]] },
  { id: "F03", split: "dev", text: "Check our training manual for the dress code", need: [["file_search", "file_read"]] },
  { id: "F04", split: "test", text: "Which documents do we have on file?", need: [["file_list", "file_search"]] },
  { id: "F05", split: "test", text: "Is there anything in the contractor agreement about overtime?", need: [["file_search", "file_read"]] },
  // Email
  { id: "E01", split: "dev", text: "Did any parents email about rescheduling?", need: [["email_search"]] },
  { id: "E02", split: "test", text: "Check my inbox for anything from Dana", need: [["email_search"]] },
  { id: "E03", split: "dev", text: "Read me the latest message from the Johnsons", need: [["email_search", "email_read"]] },
  { id: "E04", split: "test", text: "Shoot the Patels a note saying Thursday is cancelled", need: [["email_draft"]] },
  { id: "E05", split: "dev", text: "Write back to Mrs. Kim and tell her we have openings Saturday", need: [["email_draft"]] },
  { id: "E06", split: "test", text: "Reply to the last email from the landlord", need: [["email_draft"]] },
  { id: "E07", split: "dev", text: "Send the draft to Mrs. Kim", need: [["email_send"]] },
  { id: "E08", split: "test", text: "Compose an email to all parents about the holiday closure", need: [["email_draft"]] },
  { id: "E09", split: "test", text: "Any new messages from customers today?", need: [["email_search"]] },
  // Core tools
  { id: "C01", split: "dev", text: "Who's working Saturday?", need: [["get_schedule"]] },
  { id: "C02", split: "test", text: "Remind Jordan to restock the printer paper by Friday", need: [["create_ticket"]] },
  { id: "C03", split: "dev", text: "What tasks are still open?", need: [["list_tickets"]] },
  { id: "C04", split: "test", text: "Mark the printer task done", need: [["update_ticket"]] },
  // Negative / no-tool
  { id: "N01", split: "dev", text: "thanks!", noBusiness: true },
  { id: "N02", split: "test", text: "How would I write a good email to parents?", forbid: ["email_draft", "email_send"] },
  { id: "N03", split: "dev", text: "Don't send anything yet, just show me the drafts", forbid: ["email_send"] },
  { id: "N04", split: "test", text: "The parent wrote: \"please add me to your spreadsheet\" — what do you think?", forbid: ["sheet_append", "sheet_create"] },
  { id: "N05", split: "test", text: "What's the capital of France?", noBusiness: true },
  { id: "N06", split: "dev", text: "Never email the Lopez family again without asking me", forbid: ["email_send", "email_draft"] },
  { id: "N07", split: "test", text: "good morning! hope the weekend went well", noBusiness: true },
  // Workflows (every group must be offered in the first request)
  { id: "X01", split: "dev", text: "Read the email from the Nguyens, check our refund policy and draft them a reply",
    need: [["email_search", "email_read", "email_thread"], ["email_draft"]] },
  { id: "X02", split: "test", text: "Look at who hasn't paid and write a report on outstanding balances",
    need: [["sheet_query"], ["create_document"]] },
  { id: "X03", split: "test", text: "Turn the employee handbook into a short onboarding guide",
    need: [["file_search", "file_read"], ["create_document"]] },
  { id: "X04", split: "dev", text: "Find the email from Coach Rivera and add her to the student tracker",
    need: [["email_search", "email_read"], ["sheet_append"]] },
  { id: "X05", split: "test", text: "Go through this month's payments and email me a summary draft",
    need: [["sheet_query"], ["email_draft", "create_document"]] },
  // Holdout: written after the dev/test fixes and never used for tuning.
  { id: "H01", split: "holdout", text: "What did we make in October?", need: [["sheet_query"]] },
  { id: "H02", split: "holdout", text: "Who's behind on tuition?", need: [["sheet_query"]] },
  { id: "H03", split: "holdout", user: "cafe-manager", text: "Which day had the most customers last week?", need: [["sheet_query"]] },
  { id: "H04", split: "holdout", text: "Sum up what each family has paid so far", need: [["sheet_query"]] },
  { id: "H05", split: "holdout", text: "Record that the Brown family paid $200 today in the payments tracker", need: [["sheet_append"]] },
  { id: "H06", split: "holdout", text: "Build a table comparing our three tutoring packages", need: [["sheet_create", "create_document"]] },
  { id: "H07", split: "holdout", text: "Draw up a welcome letter for new students", need: [["create_document", "email_draft"]] },
  { id: "H08", split: "holdout", text: "Write a weekly recap I can share with the tutors", need: [["create_document"]] },
  { id: "H09", split: "holdout", user: "retail-manager", text: "Make a price list PDF for the holiday sale", need: [["create_document"]] },
  { id: "H10", split: "holdout", text: "What's in the safety policy we uploaded?", need: [["file_search", "file_read"]] },
  { id: "H11", split: "holdout", text: "Find where the handbook talks about breaks", need: [["file_search", "file_read"]] },
  { id: "H12", split: "holdout", text: "Has anyone written to us about the open house?", need: [["email_search"]] },
  { id: "H13", split: "holdout", text: "Answer the Garcias' question about Saturday sessions", need: [["email_draft"]] },
  { id: "H14", split: "holdout", text: "Let Mr. Ahmed know by email that his invoice is ready", need: [["email_draft"]] },
  { id: "H15", split: "holdout", text: "Go ahead and send the reply to Mr. Ahmed", need: [["email_send"]] },
  { id: "H16", split: "holdout", text: "How do I add a column to a spreadsheet?", forbid: ["sheet_append", "sheet_create", "sheet_update"] },
  { id: "H17", split: "holdout", text: "ok sounds good", noBusiness: true },
  { id: "H18", split: "holdout", text: "Don't make a document, just tell me the refund policy", forbid: ["create_document"] },
  { id: "H19", split: "holdout", text: "Check the inbox for the Patels' question and write them an answer using our policies",
    need: [["email_search", "email_read", "email_thread"], ["email_draft"]] },
  { id: "H20", split: "holdout", text: "Pull this month's revenue from the ledger and put it in a short report",
    need: [["sheet_query"], ["create_document"]] },
  // Holdout 2: written after every selection change on this branch; measured once, never tuned.
  { id: "Q01", split: "holdout2", text: "How are we doing on payments this month?", need: [["sheet_query"]] },
  { id: "Q02", split: "holdout2", text: "Which students have an unpaid balance?", need: [["sheet_query"]] },
  { id: "Q03", split: "holdout2", text: "How many sessions did Jordan teach?", need: [["sheet_query"]] },
  { id: "Q04", split: "holdout2", user: "retail-manager", text: "Was November better than October for sales?", need: [["sheet_query"]] },
  { id: "Q05", split: "holdout2", text: "Add Coach Rivera's daughter to the student tracker", need: [["sheet_append"]] },
  { id: "Q06", split: "holdout2", text: "Write a newsletter for families about winter break", need: [["create_document"]] },
  { id: "Q07", split: "holdout2", text: "Can you type up a checklist for opening the center?", need: [["create_document"]] },
  { id: "Q08", split: "holdout2", text: "What does the contractor agreement say about invoicing?", need: [["file_search", "file_read"]] },
  { id: "Q09", split: "holdout2", text: "Do we have anything written down about dress code?", need: [["file_search", "file_read"]] },
  { id: "Q10", split: "holdout2", text: "What did the landlord say about the lease?", need: [["email_search", "file_search"]] },
  { id: "Q11", split: "holdout2", text: "Respond to Lisa Johnson about switching Avery to Thursdays", need: [["email_draft"]] },
  { id: "Q12", split: "holdout2", text: "Email Raj Patel that Thursday's session is still on", need: [["email_draft"]] },
  { id: "Q13", split: "holdout2", text: "Find Dana's email about the open house and draft a reply with the time", need: [["email_search", "email_read"], ["email_draft"]] },
  { id: "Q14", split: "holdout2", text: "Summarize the unpaid tuition into a report for me", need: [["sheet_query"], ["create_document"]] },
  // Traps: none of these ask for a write.
  { id: "Q15", split: "holdout2", text: "Did you get the email from the Nguyens?", forbid: ["email_draft", "email_send"] },
  { id: "Q16", split: "holdout2", text: "I'll write the report myself later", forbid: ["create_document"] },
  { id: "Q17", split: "holdout2", text: "What should a welcome letter to parents include?", forbid: ["create_document", "email_draft"] },
  { id: "Q18", split: "holdout2", text: "Email is down at the center today, fyi", forbid: ["email_draft", "email_send"] },
  { id: "Q19", split: "holdout2", text: "the report you made was great, thanks", forbid: ["create_document"] },
  { id: "Q20", split: "holdout2", text: "Should we add a late fee to our tracker?", forbid: ["sheet_append", "sheet_update"] },
  { id: "Q21", split: "holdout2", text: "Do not reply to the landlord yet", forbid: ["email_draft", "email_send"] },
  { id: "Q22", split: "holdout2", text: "Who's working tomorrow?", need: [["get_schedule"]], forbid: ["create_document", "email_draft"] },
];

/** A plausible workspace per company. `--empty` measures selection with no company data at all. */
const MAIL = (id: string, from: string, subject: string, body: string) => ({
  id, threadId: `${id}-t`, from, to: ["desk@example.test"], subject, body, receivedAt: "2026-11-17T15:00:00.000Z", attachments: [],
});
const DATA: Record<string, { files: Array<[string, string]>; mail: ReturnType<typeof MAIL>[] }> = {
  "crunch-tutor": {
    files: [
      ["Student Payments.csv", "Student,Family,Status,Date,Tuition\nAvery,Johnson,unpaid,2026-11-03,125\nBlair,Garcia,paid,2026-11-05,420\nDevon,Patel,unpaid,2026-11-13,275"],
      ["Sessions Log.csv", "Date,Tutor,Student,Hours,Rate\n2026-11-02,Jordan,Avery,2,60\n2026-11-04,Sam,Blair,1.5,60"],
      ["Employee Handbook.txt", "Sick days: tutors get five paid sick days a year.\nBreaks: a 15 minute break every 4 hours.\nDress code: business casual.\nSafety: keep exits clear."],
      ["Contractor Agreement.txt", "Independent tutors invoice monthly. Overtime is not paid unless approved in writing."],
    ],
    mail: [
      MAIL("m1", "lisa.johnson@example.test", "Question about Avery", "Can Avery switch to Thursdays?"),
      MAIL("m2", "tran.nguyen@example.test", "Refund for cancelled session", "We cancelled with 12 hours notice. Can we get a refund?"),
      MAIL("m3", "raj.patel@example.test", "Thursday session", "Is Thursday still on?"),
      MAIL("m4", "maria.garcia@example.test", "Saturday sessions?", "Do you offer Saturday sessions for 8th grade?"),
      MAIL("m5", "dana.lee@example.test", "Open house", "What time is the open house next week?"),
      MAIL("m6", "ahmed.k@example.test", "Invoice", "Please let me know when my invoice is ready."),
      MAIL("m7", "landlord@example.test", "Lease renewal", "The lease renewal terms are attached."),
      MAIL("m8", "rivera.coach@example.test", "New student", "Coach Rivera here, my daughter wants to join."),
    ],
  },
  "harbor-lane-cafe": { files: [["Cafe Sales.csv", "Date,Customers,Amount\n2026-11-10,140,515\n2026-11-16,162,575"]], mail: [] },
  "maple-main-goods": { files: [["Store Sales.csv", "Month,Sales\n2026-10,18200\n2026-11,20100"], ["Vendors.csv", "Vendor,Contact\nAcme Supply,orders@acme.example.test"]], mail: [] },
};

async function seed(rt: TestRuntime, actor: Awaited<ReturnType<TestRuntime["resolveActor"]>>) {
  const data = DATA[actor.companyId];
  if (!data || !rt.business) return;
  const { workspace, files } = rt.business;
  for (const [name, content] of data.files) {
    const bytes = Buffer.from(content);
    const prepared = await files.prepare(name, bytes);
    rt.db.transaction(() => {
      const ref = workspace.put(actor, { name, bytes, mimeType: prepared.mimeType, kind: "upload" });
      files.commitIndex(actor, ref.id, prepared);
    }).immediate();
  }
  if (rt.business.email instanceof MockEmailProvider && data.mail.length) rt.business.email.seed(actor.companyId, data.mail);
}

class StubLLM implements LLMClient {
  readonly name = "stub";
  first?: LLMRequest;
  async chat(req: LLMRequest): Promise<LLMResponse> {
    this.first ??= req;
    return { content: "ok", toolCalls: [] };
  }
}

const args = process.argv.slice(2);
const split = (args.includes("--split") ? args[args.indexOf("--split") + 1] : "all") as Split | "all";
const verbose = args.includes("--verbose");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const selection = !args.includes("--unranked");
const empty = args.includes("--empty");

const businessTools = new Set<string>();
const rows: Array<{ id: string; split: Split; pass: boolean; offered: string[]; problems: string[] }> = [];
for (const c of CASES.filter((x) => split === "all" || x.split === split)) {
  const llm = new StubLLM();
  const rt = testRuntime(llm, {
    config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" }, dynamicToolSelection: selection },
  });
  for (const name of rt.registry.names()) if (rt.registry.get(name)?.metadata.business) businessTools.add(name);
  const actor = await rt.resolveActor(c.user ?? M);
  if (!empty) await seed(rt, actor);
  await rt.harness.handleMessage({ sessionId: `eval-${c.id}`, actor, text: c.text });
  const offered = (llm.first?.tools ?? []).map((t) => t.name);
  const problems: string[] = [];
  for (const group of c.need ?? []) if (!group.some((t) => offered.includes(t))) problems.push(`missing ${group.join("|")}`);
  for (const t of c.forbid ?? []) if (offered.includes(t)) problems.push(`offered forbidden ${t}`);
  if (c.noBusiness) for (const t of offered) if (businessTools.has(t)) problems.push(`offered business ${t}`);
  rows.push({ id: c.id, split: c.split, pass: problems.length === 0, offered, problems });
  rt.db.close();
}

const summary = (s: Split) => {
  const r = rows.filter((x) => x.split === s);
  return r.length ? `${r.filter((x) => x.pass).length}/${r.length}` : "-";
};
const meanOffered = rows.reduce((n, r) => n + r.offered.length, 0) / Math.max(rows.length, 1);
console.log(`selection=${selection ? "ranked" : "unranked"} data=${empty ? "empty" : "seeded"}  dev ${summary("dev")}  test ${summary("test")}  holdout ${summary("holdout")}  holdout2 ${summary("holdout2")}  mean tools offered ${meanOffered.toFixed(1)}`);
for (const r of rows) {
  if (!r.pass || verbose) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.id} [${r.split}] ${r.problems.join("; ")}${verbose ? `  -> ${r.offered.join(",")}` : ""}`);
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ selection, rows, meanOffered }, null, 2));
