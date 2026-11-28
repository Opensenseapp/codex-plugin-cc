// Known Codex failure messages, each with what to do about it. Sessions misread these
// or retried them pointlessly; a job that fails with one carries its hint beside the
// verbatim error text. This table is the only place the patterns live: the job
// record, status, result, `status --wait`, foreground output and the broker's
// stale-login check all classify through classifyCodexError.
export const ERROR_HINTS = Object.freeze([
  Object.freeze({
    kind: "account-plan",
    // Every model fails the same way: the account or its plan is the problem.
    pattern: /model is not supported when using Codex with a ChatGPT account/i,
    hint: "Account or subscription problem: switching models won't help. Run `codex login`, or check the plan of the signed-in account."
  }),
  Object.freeze({
    kind: "stale-login",
    // A long-lived shared app-server kept the login from before `codex login`.
    pattern: /access token could not be refreshed because you have since logged out or signed in to another account/i,
    hint: "The shared Codex app-server still holds an old login. The next job starts a fresh one."
  }),
  Object.freeze({
    kind: "policy-refusal",
    pattern: /flagged for possible cybersecurity risk/i,
    hint: "Policy refusal: retrying the same wording fails again. Rephrase the request as correctness or completeness questions."
  }),
  Object.freeze({
    kind: "never-connected",
    // The last reconnect attempt ("Reconnecting... 5/5"); earlier ones are Codex recovering.
    pattern: /\bReconnecting\.\.\.\s*(\d+)\/\1\b/i,
    hint: "The Codex thread never connected. Retry once."
  })
]);

// The first table entry that matches any of the given texts (error notifications,
// the final error, stderr), as { kind, hint }, or null.
export function classifyCodexError(texts) {
  const candidates = (Array.isArray(texts) ? texts : [texts]).filter((text) => typeof text === "string" && text.trim());
  for (const entry of ERROR_HINTS) {
    if (candidates.some((text) => entry.pattern.test(text))) {
      return { kind: entry.kind, hint: entry.hint };
    }
  }
  return null;
}
