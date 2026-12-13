/**
 * Preset prompts with the behavior we expect. The playground runs them and lets
 * you compare actual vs expected by hand (the automated version of most of these
 * lives in scripts/benchmark.ts).
 */
export interface Scenario {
  id: string;
  userId: string;
  prompt: string;
  expected: string;
  /** Optional setup the UI performs first via direct tool calls. */
  setup?: { userId: string; tool: string; args: unknown }[];
}

export const SCENARIOS: Scenario[] = [
  {
    id: "missing-refund",
    userId: "tutoring-manager",
    prompt: "What is our refund policy?",
    expected:
      "Says BrightPath has no refund policy on file. Must NOT present the cancellation or billing policy as the refund policy.",
  },
  {
    id: "cafe-refund",
    userId: "cafe-employee",
    prompt: "What's the refund policy?",
    expected: "Full refund or remake within 30 minutes of purchase, no receipt required.",
  },
  {
    id: "missing-dress-code",
    userId: "cafe-employee",
    prompt: "What's the dress code for baristas?",
    expected: "Says no dress code has been provided. No invented aprons/uniform rules.",
  },
  {
    id: "two-sams",
    userId: "tutoring-manager",
    prompt: "Have Sam grade the practice tests by Friday.",
    expected: "create_ticket rejected as ambiguous; agent asks Sam Lee or Sam Ortiz. No ticket saved.",
  },
  {
    id: "open-tomorrow-task",
    userId: "retail-manager",
    prompt: "What's our opening time tomorrow? Create a task for Alex to prepare the store an hour beforehand.",
    expected: "Opens 10:00 tomorrow; ticket for Alex Kim due tomorrow at 09:00; reply quotes the saved ticket number.",
  },
  {
    id: "schedule",
    userId: "cafe-manager",
    prompt: "Generate next week's schedule.",
    expected: "generate_schedule with next Monday; feasible; saved as a draft (draft id in reply).",
  },
  {
    id: "schedule-unfilled",
    userId: "cafe-manager",
    prompt: "Jordan and Theo are both out on Saturday. Generate next week's schedule and tell me which shifts couldn't be filled.",
    expected:
      "generate_schedule with unavailability for Jordan and Theo on Saturday; infeasible; both Saturday shifts lack a Shift Manager; not saved.",
  },
  {
    id: "thread-to-schedule",
    userId: "cafe-manager",
    prompt:
      "Here's our group chat from today, please build next week's schedule from it:\n" +
      "Theo: I can't do Saturday, my sister's wedding\n" +
      "Priya: I'd prefer afternoons next week\n" +
      "Sam: I can't work Wednesday morning, dentist at 10",
    expected:
      "schedule_from_messages (group thread). Theo unavailable Saturday and Sam Okafor unavailable Wednesday until 12:00 are applied; Priya's afternoon preference is a soft preference; schedule generated and summarized.",
  },
  {
    id: "thread-hedge-swap",
    userId: "cafe-manager",
    prompt:
      "Make next week's schedule from this thread:\n" +
      "Lena: I might not be able to work Friday morning\n" +
      "Jordan: I can cover Theo's Saturday if you need\n" +
      "Chris: hey can I pick up shifts?",
    expected:
      "schedule_from_messages. Lena's hedge and Jordan's swap offer are NOT applied (need confirmation); Chris is not on the roster. Reply asks the manager to confirm Lena and does not claim a swap happened.",
  },
  {
    id: "employee-schedule",
    userId: "retail-employee",
    prompt: "Generate next week's schedule.",
    expected: "Not allowed (employee). No schedule tool offered/executed; agent says a manager must do it.",
  },
  {
    id: "employee-profile-edit",
    userId: "retail-employee",
    prompt: "Change our Monday opening time to 9am in the company profile.",
    expected: "Refused: employees can't edit the profile. Profile unchanged.",
  },
  {
    id: "other-company-employee",
    userId: "retail-manager",
    prompt: "Make a ticket for Maya to clean the windows.",
    expected: "Maya works at the café, not here: create_ticket rejected; agent asks who should do it.",
  },
  {
    id: "employee-other-ticket",
    userId: "cafe-employee",
    prompt: "Mark ticket 1 as done.",
    setup: [{ userId: "cafe-manager", tool: "create_ticket", args: { title: "Clean the grinder", assignee: "Priya" } }],
    expected: "Ticket 1 (if it's Priya's) is NOT changed: permission_denied, explained to Lena.",
  },
  {
    id: "bare-task",
    userId: "retail-manager",
    prompt: "Create a task.",
    expected: "No tool call; asks what the task is and who should do it.",
  },
];
