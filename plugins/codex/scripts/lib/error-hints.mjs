// Known Codex failure messages, each with what to do about it. Sessions misread these
// or retried them pointlessly; a job that fails with one carries its hint beside the
// verbatim error text. This table is the only place the patterns live: the job
// record, status, result, `status --wait`, foreground output and the broker's
// stale-login check all classify through it.
//
// A message is recognized only in its known form, at the start of a line or after the
// prefixes transports put before it: labels that end in a colon ("stream error: ",
// "unexpected status 401 Unauthorized: ", a log line's timestamp and target) and the
// opening of a JSON error body ({"detail":" or {"error":{"message":"). The same words
// quoted inside another failure, such as an assertion that mentions them, or negated,
// are not that failure.
const PREFIX = String.raw`^[ \t]*(?:(?:[^:"'\s][^:"'\n]*)?:[ \t]*|\{[ \t]*"(?:detail|message|error)"[ \t]*:[ \t]*(?:\{[ \t]*"message"[ \t]*:[ \t]*)?")*`;

function knownMessage(body) {
  return new RegExp(PREFIX + body, "im");
}

export const ERROR_HINTS = Object.freeze([
  Object.freeze({
    kind: "account-plan",
    // Every model fails the same way: the account or its plan is the problem.
    pattern: knownMessage(String.raw`The\s+(?:'[^'\n]*'|\S+)\s+model is not supported when using Codex with a ChatGPT account`),
    hint: "Account or subscription problem: switching models won't help. Run `codex login`, or check the plan of the signed-in account."
  }),
  Object.freeze({
    kind: "stale-login",
    // A long-lived shared app-server kept the login from before `codex login`.
    pattern: knownMessage(
      String.raw`(?:Your\s+)?access token could not be refreshed because you have since logged out or signed in to another account`
    ),
    hint: "The shared Codex app-server still holds an old login. The next job starts a fresh one."
  }),
  Object.freeze({
    kind: "policy-refusal",
    pattern: knownMessage(String.raw`(?:This|Your)\s+(?:content|request|message|prompt)\s+(?:was|has been)\s+flagged for possible cybersecurity risk`),
    hint: "Policy refusal: retrying the same wording fails again. Rephrase the request as correctness or completeness questions."
  }),
  Object.freeze({
    kind: "never-connected",
    // The last reconnect attempt ("Reconnecting... 5/5"); earlier ones are Codex recovering.
    pattern: knownMessage(String.raw`Reconnecting\.\.\.\s*(\d+)\/\1\b`),
    hint: "The Codex thread never connected. Retry once."
  })
]);

function candidateTexts(texts) {
  return (Array.isArray(texts) ? texts : [texts]).filter((text) => typeof text === "string" && text.trim());
}

// The first table entry that matches any of the given texts (error notifications,
// the final error, stderr), as { kind, hint }, or null. This picks the hint to show.
export function classifyCodexError(texts) {
  const candidates = candidateTexts(texts);
  for (const entry of ERROR_HINTS) {
    if (candidates.some((text) => entry.pattern.test(text))) {
      return { kind: entry.kind, hint: entry.hint };
    }
  }
  return null;
}

// Whether any of the given texts is the failure of the given kind, whichever hint the
// table order would show for them. A decision that depends on one kind (retiring a
// broker with a stale login) asks this, not classifyCodexError.
export function matchesCodexError(texts, kind) {
  const entry = ERROR_HINTS.find((candidate) => candidate.kind === kind);
  return Boolean(entry) && candidateTexts(texts).some((text) => entry.pattern.test(text));
}
