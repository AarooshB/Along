const codeInText = /\b((?:approve|cancel|deny|reject)\s+|code if you have several waiting:\s*)[a-f\d]{32}\b/gi;

/** A confirmation code is for the human recipient and carries no context the model needs. */
export function redactApprovalCodes(text: string): string {
  return text.replace(codeInText, "$1[code omitted]");
}
