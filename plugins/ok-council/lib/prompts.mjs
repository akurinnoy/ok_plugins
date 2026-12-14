function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toClampedScore(raw) {
  let num;
  if (typeof raw === "number") {
    num = raw;
  } else if (typeof raw === "string" && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.min(10, Math.max(1, num));
}

function normalizeLetter(raw, validMap) {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw
    .trim()
    .replace(/^response\s+/i, "")
    .trim()
    .toUpperCase();
  return validMap.get(cleaned) ?? null;
}

function findBalancedJsonObjects(text) {
  const results = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{") {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed)) {
              results.push(parsed);
            }
          } catch {
            // Ignore non-JSON balanced braces in prose or code snippets
          }
          break;
        }
      }
    }
  }
  return results;
}

export function buildOpinionPrompt(query, modelCount) {
  return [
    `You are one of ${modelCount} independent advisors on an AI Council deliberating on the question below.`,
    "You have not seen the other advisors' responses. Provide your strongest independent analysis:",
    "- Take a clear, defensible position rather than hedging everything.",
    "- Explain the critical trade-offs, failure modes, and hidden constraints.",
    "- Call out edge cases or blind spots that superficial answers usually miss.",
    "- Recommend concrete, actionable steps.",
    "",
    "## Question & Context",
    "",
    String(query),
  ].join("\n");
}

export function buildReviewPrompt(query, anonEntries) {
  const entries = Array.isArray(anonEntries) ? anonEntries : [];
  const sampleScores = {};
  for (let i = 0; i < entries.length; i++) {
    const letter = entries[i].letter;
    sampleScores[letter] = {
      accuracy: i === 0 ? 8 : 7,
      insight: i === 0 ? 7 : 8,
    };
  }
  const sampleFirst = entries[0]?.letter ?? "A";
  const sampleJson = JSON.stringify({
    scores:
      Object.keys(sampleScores).length > 0
        ? sampleScores
        : { A: { accuracy: 8, insight: 7 } },
    strongest: sampleFirst,
  });

  const renderedResponses = entries
    .map((entry) => `### Response ${entry.letter}\n\n${entry.text}`)
    .join("\n\n---\n\n");

  return [
    "You are conducting a blind peer review of anonymized council responses to the question below.",
    "",
    "## Original Question",
    "",
    String(query),
    "",
    "## Anonymized Responses",
    "",
    renderedResponses,
    "",
    "## Review Instructions",
    "",
    "Write a concise, rigorous critique covering:",
    "1. **Strongest response** — which response is best reasoned and why.",
    "2. **Biggest blind spot** — the most dangerous flaw, false assumption, or omission across the responses.",
    "3. **Missed by all** — any important angle or risk that every response overlooked.",
    "",
    "Finish your review with a fenced `json` block scoring every response from 1 to 10 on `accuracy` and `insight`, and naming the single `strongest` response letter:",
    "",
    "```json",
    sampleJson,
    "```",
  ].join("\n");
}

export function buildChairmanPrompt(query, opinions, reviews, anonMap) {
  const safeOpinions = Array.isArray(opinions) ? opinions : [];
  const safeReviews = Array.isArray(reviews) ? reviews : [];
  const safeAnonMap = isPlainObject(anonMap) ? anonMap : {};

  const mappingLines = safeOpinions.map((op) => {
    const letter = safeAnonMap[op.name];
    return letter ? `- Response ${letter} = \`${op.name}\`` : `- \`${op.name}\``;
  });

  const opinionsSection = safeOpinions
    .map((op) => {
      const letter = safeAnonMap[op.name];
      const label = letter ? `${op.name} (Response ${letter})` : op.name;
      return `### ${label}\n\n${op.text}`;
    })
    .join("\n\n---\n\n");

  const reviewsSection =
    safeReviews.length > 0
      ? safeReviews
          .map((rev) => `### Peer Review by ${rev.reviewer}\n\n${rev.text}`)
          .join("\n\n---\n\n")
      : "_Peer review phase was skipped for this session._";

  const modelList = safeOpinions.map((op) => `\`${op.name}\``).join(", ");

  return [
    "You are the Chairman of an AI Council. Synthesize the advisors' first opinions and blind peer reviews into a decisive, high-signal verdict.",
    "Do not produce watered-down consensus: preserve genuine disagreements, incorporate valid blind spots caught during peer review, and make a concrete recommendation.",
    "",
    "## Original Question",
    "",
    String(query),
    "",
    "## Advisor Attribution Map",
    "",
    ...mappingLines,
    "",
    "## Phase 1 — Advisor Opinions",
    "",
    opinionsSection,
    "",
    "## Phase 2 — Blind Peer Reviews",
    "",
    reviewsSection,
    "",
    "## Required Verdict Format",
    "",
    "Produce your synthesis in Markdown using these exact section headings in order:",
    "",
    "## Where the Council Agrees",
    "## Where the Council Clashes",
    "## Blind Spots Caught",
    "## Recommendation",
    "## First Next Step",
    "## Sources",
    "",
    `In \`## Sources\`, explicitly cite the advisor model names (${modelList}) whose arguments or peer critiques shaped your verdict.`,
  ].join("\n");
}

export function parseReviewScores(reviewText, validLetters, ownLetter) {
  if (typeof reviewText !== "string" || reviewText.trim().length === 0) {
    return { scores: {}, strongest: null };
  }

  const validMap = new Map();
  if (Array.isArray(validLetters)) {
    for (const letter of validLetters) {
      if (typeof letter === "string" && letter.trim().length > 0) {
        validMap.set(letter.trim().toUpperCase(), letter.trim());
      }
    }
  }

  const ownCanonical = normalizeLetter(ownLetter, validMap);
  const objects = findBalancedJsonObjects(reviewText);

  let targetObj = null;
  for (const obj of objects) {
    if (Object.hasOwn(obj, "scores") && isPlainObject(obj.scores)) {
      targetObj = obj;
    }
  }

  if (!targetObj) {
    return { scores: {}, strongest: null };
  }

  const scores = {};
  for (const [rawLetter, rawEntry] of Object.entries(targetObj.scores)) {
    const letter = normalizeLetter(rawLetter, validMap);
    if (!letter || letter === ownCanonical) {
      continue;
    }
    if (!isPlainObject(rawEntry)) {
      continue;
    }
    const accuracy = toClampedScore(rawEntry.accuracy);
    const insight = toClampedScore(rawEntry.insight);
    if (accuracy !== null && insight !== null) {
      scores[letter] = { accuracy, insight };
    }
  }

  const pickedStrongest = normalizeLetter(targetObj.strongest, validMap);
  const strongest =
    pickedStrongest && pickedStrongest !== ownCanonical
      ? pickedStrongest
      : null;

  return { scores, strongest };
}

export function extractSources(verdictText, modelNames) {
  if (
    typeof verdictText !== "string" ||
    verdictText.trim().length === 0 ||
    !Array.isArray(modelNames) ||
    modelNames.length === 0
  ) {
    return [];
  }

  let searchScope = verdictText;
  const headingMatch = /^(#{1,4})\s+Sources\b[^\n]*$/im.exec(verdictText);
  if (headingMatch) {
    const level = headingMatch[1].length;
    const afterHeading = verdictText.slice(
      headingMatch.index + headingMatch[0].length
    );
    const nextHeadingPattern = new RegExp(`^#{1,${level}}\\s+\\S`, "m");
    const nextHeadingMatch = nextHeadingPattern.exec(afterHeading);
    searchScope = nextHeadingMatch
      ? afterHeading.slice(0, nextHeadingMatch.index)
      : afterHeading;
  }

  const seen = new Set();
  const matched = [];
  for (const rawName of modelNames) {
    if (typeof rawName !== "string") {
      continue;
    }
    const name = rawName.trim();
    if (!name || seen.has(name)) {
      continue;
    }
    const pattern = new RegExp(
      `(?<![a-z0-9])${escapeRegExp(name)}(?![a-z0-9])`,
      "i"
    );
    if (pattern.test(searchScope)) {
      seen.add(name);
      matched.push(name);
    }
  }

  return matched;
}
