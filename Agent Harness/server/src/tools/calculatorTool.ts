/**
 * calculate: exact arithmetic, percentages, financial formulas and unit conversions.
 * Deterministic (utility/calculator.ts); the model only supplies a numeric expression.
 */
import { z } from "zod";
import { ToolInputError, defineTool, repairLooseArgs } from "../harness/toolRegistry";
import { missingBusinessOperand } from "./externalRouting";
import { CalcError, evaluate } from "../utility/calculator";

export const calculatorSchema = z.strictObject({
  expression: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe(
      'Math using numbers only, e.g. "15% of 4200", "(50*12)*0.9", "pmt(5%/12, 36, 20000)", "5 mi to km". ' +
        "Never put words or unknown values in it.",
    ),
});

export function createCalculatorTool() {
  return defineTool({
    name: "calculate",
    repairArgs: repairLooseArgs(),
    description:
      "Exact arithmetic, percentages, financial formulas and unit conversions. Use for every calculation " +
      "instead of mental math. Numbers only — if a value is unknown, ask the user.",
    inputSchema: calculatorSchema,
    resultKind: "calculation",
    maxCallsPerTurn: 4,
    aliases: ["calculator", "calc", "math", "compute", "evaluate"],
    examples: [
      { label: "15% of 4,200", input: { expression: "15% of 4,200" } },
      { label: "Loan payment", input: { expression: "pmt(5%/12, 36, 20000)" } },
      { label: "Miles to km", input: { expression: "5 mi to km" } },
    ],
    outputSchema: z.object({ expression: z.string(), result: z.string(), value: z.number(), unit: z.string().optional() }),
    execute: (input, ctx) => {
      const missing = ctx.conversation && missingBusinessOperand(ctx.conversation.userMessage);
      if (missing && !ctx.trustedCalculationValues?.some((value) => input.expression.match(/-?\d[\d,]*(?:\.\d+)?/g)?.some((n) => Number(n.replaceAll(",", "")) === value))) {
        throw new ToolInputError(`Ask the user for their ${missing}, or look it up in an authorized spreadsheet.`);
      }
      try {
        const r = evaluate(input.expression);
        return { expression: r.normalized, result: r.formatted, value: r.value, ...(r.unit ? { unit: r.unit } : {}) };
      } catch (err) {
        if (err instanceof CalcError) throw new ToolInputError(err.message);
        throw err;
      }
    },
    formatForModel: (out) => JSON.stringify({ expression: out.expression, result: out.result }),
  });
}
