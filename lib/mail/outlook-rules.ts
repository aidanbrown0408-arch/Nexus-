// Gmail filter criteria → an Outlook inbox rule, in one place.
//
// Nexus's filters are written in Gmail's terms (lib/filters.ts,
// lib/filter-parse.ts): from / to / subject fields plus raw Gmail search
// syntax in `query` and `negatedQuery`. Outlook rules (Graph messageRules)
// have their own conditions, with different matching. Everything that
// translates between the two lives here, so the rule Nexus creates, the
// preview the user approves, and the backlog sweep all agree.
//
// Three things the translation never does:
//
//   - Silently drop a condition. Anything Outlook can't express is named
//     in `unsupported`, and the preview says so.
//   - Silently widen a rule. Dropping a narrowing condition makes a trash
//     rule catch more; when that happens the preview is computed from
//     what the rule will *actually* do, so the user sees the wider set
//     before approving it.
//   - Delete permanently. The action is always "move to Deleted Items".
//
// Matching semantics: Outlook rule strings match as case-insensitive
// substrings; several values in one condition are OR'd; different
// conditions are AND'd; any matching exception exempts the message.
// `ruleMatches` implements exactly that, and is what the preview and
// sweep run — never Outlook's search, whose word matching differs.

import type { FilterCriteria } from "../filters";

export type RulePredicates = {
  senderContains?: string[];
  recipientContains?: string[];
  subjectContains?: string[];
  bodyOrSubjectContains?: string[];
  hasAttachments?: boolean;
};

export type OutlookRuleTranslation = {
  conditions: RulePredicates;
  exceptions: RulePredicates;
  // Plain-English, user-facing: what this rule can't do that the Gmail
  // version would have.
  unsupported: string[];
  // Things the user should know that don't widen the rule.
  notes: string[];
  // KQL for Graph's $search, used only to *find candidates* for the
  // preview and sweep (ruleMatches decides what actually matches).
  kql: string;
};

type Token = { negated: boolean; key: string | null; value: string; phrase: boolean };

/**
 * Split Gmail search syntax into terms. Handles quoted phrases, key:value
 * operators, leading "-" negation, and leaves parentheses / OR / braces
 * as their own tokens so they can be reported as unsupported.
 */
export function tokenizeGmailQuery(query: string): Token[] {
  const tokens: Token[] = [];
  const re = /\s*(-)?(?:([a-zA-Z_]+):)?("([^"]*)"|\(|\)|\{|\}|[^\s()"{}]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(query)) !== null) {
    if (match[0].trim() === "") break;
    const negated = Boolean(match[1]);
    const key = match[2] ? match[2].toLowerCase() : null;
    const phrase = match[4] !== undefined;
    const value = phrase ? match[4] : match[3];
    tokens.push({ negated, key, value, phrase });
  }
  return tokens;
}

// Gmail operators Outlook rules have no condition for, described for the
// user. Anything not listed and not handled is reported generically.
const UNSUPPORTED_OPERATORS: Record<string, string> = {
  older_than: "age (older than)",
  newer_than: "age (newer than)",
  after: "date (after)",
  before: "date (before)",
  list: "mailing list",
  category: "Gmail category",
  label: "Gmail label",
  is: "read/starred state",
  in: "folder",
  larger: "size",
  smaller: "size",
  filename: "attachment name",
  cc: "Cc address",
  bcc: "Bcc address",
  deliveredto: "delivered-to address",
};

function describeToken(t: Token): string {
  return `${t.negated ? "-" : ""}${t.key ? `${t.key}:` : ""}${t.phrase ? `"${t.value}"` : t.value}`;
}

function add(target: RulePredicates, key: keyof Omit<RulePredicates, "hasAttachments">, value: string) {
  const v = value.trim();
  if (!v) return;
  const list = target[key] ?? [];
  if (!list.some((x) => x.toLowerCase() === v.toLowerCase())) list.push(v);
  target[key] = list;
}

function kqlTerm(key: string, value: string): string {
  return `${key}:"${value.replace(/"/g, "")}"`;
}

export function translateCriteria(criteria: FilterCriteria): OutlookRuleTranslation {
  const conditions: RulePredicates = {};
  const exceptions: RulePredicates = {};
  const unsupported: string[] = [];
  const notes: string[] = [];
  const kql: string[] = [];

  if (criteria.from?.trim()) {
    add(conditions, "senderContains", criteria.from);
    kql.push(kqlTerm("from", criteria.from.trim()));
  }
  if (criteria.to?.trim()) {
    add(conditions, "recipientContains", criteria.to);
    kql.push(kqlTerm("to", criteria.to.trim()));
  }
  if (criteria.subject?.trim()) {
    add(conditions, "subjectContains", criteria.subject);
    kql.push(kqlTerm("subject", criteria.subject.trim()));
  }
  if (criteria.hasAttachment) {
    conditions.hasAttachments = true;
    kql.push("hasattachments:true");
  }

  // The free-text query: words and phrases become one "body or subject
  // contains" phrase; field operators map where Outlook has the field.
  if (criteria.query?.trim()) {
    const words: string[] = [];
    for (const t of tokenizeGmailQuery(criteria.query)) {
      if (t.negated) {
        unsupported.push(`excluding ${describeToken({ ...t, negated: false })} inside the search`);
        continue;
      }
      if (!t.key) {
        if (["(", ")", "{", "}"].includes(t.value) || t.value.toUpperCase() === "OR") {
          unsupported.push("OR / grouping in the search");
          continue;
        }
        words.push(t.value);
        continue;
      }
      if (t.key === "from") add(conditions, "senderContains", t.value);
      else if (t.key === "to") add(conditions, "recipientContains", t.value);
      else if (t.key === "subject") add(conditions, "subjectContains", t.value);
      else if (t.key === "has" && t.value.toLowerCase() === "attachment") conditions.hasAttachments = true;
      else unsupported.push(UNSUPPORTED_OPERATORS[t.key] ?? `the "${t.key}:" search`);
    }
    if (words.length) {
      const phrase = words.join(" ");
      add(conditions, "bodyOrSubjectContains", phrase);
      kql.push(`"${phrase.replace(/"/g, "")}"`);
      if (words.length > 1) {
        notes.push(`Outlook matches "${phrase}" as one phrase, so it catches a little less than Gmail would.`);
      }
    }
  }

  // Exceptions. Values in one Outlook exception are OR'd, so an exception
  // here can only exempt *more* than Gmail's would — the rule gets
  // narrower, which is the safe direction — but one Outlook can't express
  // would make the rule wider, so those are reported.
  if (criteria.negatedQuery?.trim()) {
    const words: string[] = [];
    for (const t of tokenizeGmailQuery(criteria.negatedQuery)) {
      if (t.negated) {
        unsupported.push(`a double negative in the exceptions (${describeToken(t)})`);
        continue;
      }
      if (!t.key) {
        if (["(", ")", "{", "}"].includes(t.value) || t.value.toUpperCase() === "OR") continue;
        words.push(t.value);
        continue;
      }
      if (t.key === "from") add(exceptions, "senderContains", t.value);
      else if (t.key === "to") add(exceptions, "recipientContains", t.value);
      else if (t.key === "subject") add(exceptions, "subjectContains", t.value);
      else if (t.key === "has" && t.value.toLowerCase() === "attachment") exceptions.hasAttachments = true;
      else unsupported.push(`the exception for ${UNSUPPORTED_OPERATORS[t.key] ?? `"${t.key}:"`}`);
    }
    for (const w of words) add(exceptions, "bodyOrSubjectContains", w);
  }

  return { conditions, exceptions, unsupported, notes, kql: kql.join(" ") };
}

/** Does this translation still name a sender, recipient or subject? */
export function translationIsAnchored(t: OutlookRuleTranslation): boolean {
  return Boolean(
    t.conditions.senderContains?.length ||
      t.conditions.recipientContains?.length ||
      t.conditions.subjectContains?.length
  );
}

// --- matching -------------------------------------------------------------

export type MatchableMessage = {
  senderName: string;
  senderAddress: string;
  recipients: string[];
  subject: string;
  body: string;
  hasAttachments: boolean;
};

const has = (haystack: string, needle: string) =>
  haystack.toLowerCase().includes(needle.toLowerCase());

function predicatesMatch(p: RulePredicates, m: MatchableMessage, mode: "all" | "any"): boolean {
  const checks: boolean[] = [];
  if (p.senderContains?.length) {
    checks.push(p.senderContains.some((v) => has(m.senderAddress, v) || has(m.senderName, v)));
  }
  if (p.recipientContains?.length) {
    checks.push(p.recipientContains.some((v) => m.recipients.some((r) => has(r, v))));
  }
  if (p.subjectContains?.length) {
    checks.push(p.subjectContains.some((v) => has(m.subject, v)));
  }
  if (p.bodyOrSubjectContains?.length) {
    checks.push(p.bodyOrSubjectContains.some((v) => has(m.subject, v) || has(m.body, v)));
  }
  if (p.hasAttachments) checks.push(m.hasAttachments);
  if (!checks.length) return mode === "all";
  return mode === "all" ? checks.every(Boolean) : checks.some(Boolean);
}

/** Would the Outlook rule built from `t` act on this message? */
export function ruleMatches(t: OutlookRuleTranslation, m: MatchableMessage): boolean {
  if (!predicatesMatch(t.conditions, m, "all")) return false;
  const hasExceptions = Object.keys(t.exceptions).length > 0;
  return !(hasExceptions && predicatesMatch(t.exceptions, m, "any"));
}

// --- Graph rule body ------------------------------------------------------

function nonEmpty(p: RulePredicates): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (Array.isArray(v) ? v.length : v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The messageRule body to POST. The action is a move to Deleted Items
 * (the folder id is resolved by the caller), never `delete` or
 * `permanentDelete`.
 */
export function ruleBody(
  t: OutlookRuleTranslation,
  displayName: string,
  deletedItemsFolderId: string
): Record<string, unknown> {
  const exceptions = nonEmpty(t.exceptions);
  return {
    displayName: displayName.slice(0, 250),
    sequence: 1,
    isEnabled: true,
    conditions: nonEmpty(t.conditions) ?? {},
    ...(exceptions ? { exceptions } : {}),
    actions: { moveToFolder: deletedItemsFolderId, stopProcessingRules: false },
  };
}

/** An existing Outlook rule, read back into Nexus's filter terms. */
export function ruleToCriteria(rule: {
  conditions?: RulePredicates | null;
  exceptions?: RulePredicates | null;
}): FilterCriteria {
  const c = rule.conditions ?? {};
  const e = rule.exceptions ?? {};
  const words = c.bodyOrSubjectContains ?? [];
  const exceptWords = [
    ...(e.senderContains ?? []).map((v) => `from:${v}`),
    ...(e.subjectContains ?? []).map((v) => `subject:${v}`),
    ...(e.bodyOrSubjectContains ?? []),
  ];
  return {
    from: c.senderContains?.join(" or ") || undefined,
    to: c.recipientContains?.join(" or ") || undefined,
    subject: c.subjectContains?.join(" or ") || undefined,
    hasAttachment: c.hasAttachments || undefined,
    query: words.length ? words.join(" or ") : undefined,
    negatedQuery: exceptWords.length ? exceptWords.join(" ") : undefined,
  };
}
