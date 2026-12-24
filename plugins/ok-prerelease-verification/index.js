import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureConfigFile, resolveDataRoot } from "./lib/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, "skills");

const ESCAPE_MAP = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\([nrt"\\])/g, (_, ch) => ESCAPE_MAP[ch] ?? ch);
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function parseSkillMarkdown(rawText) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { frontmatter: {}, content: text };
  }

  const yamlBlock = match[1];
  const content = text.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
  const lines = yamlBlock.split(/\r?\n/);
  const frontmatter = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) {
      i += 1;
      continue;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
    if (!keyMatch) {
      i += 1;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    i += 1;

    if (/^[|>][+-]?$/.test(rest)) {
      const isLiteral = rest.startsWith("|");
      const blockLines = [];
      let baseIndent = null;

      while (i < lines.length) {
        const nextLine = lines[i];
        if (nextLine.trim() === "") {
          blockLines.push("");
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^([ \t]+)(.*)$/);
        if (!indentMatch) {
          break;
        }
        if (baseIndent === null) {
          baseIndent = indentMatch[1].length;
        }
        blockLines.push(nextLine.slice(Math.min(baseIndent, indentMatch[1].length)));
        i += 1;
      }

      if (isLiteral) {
        frontmatter[key] = blockLines.join("\n").replace(/\n+$/, "");
      } else {
        frontmatter[key] = blockLines
          .map((l) => l.trim())
          .filter(Boolean)
          .join(" ");
      }
      continue;
    }

    const continuationParts = rest ? [unquoteYamlScalar(rest)] : [];
    const wasQuoted =
      (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
      (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2);

    if (!wasQuoted) {
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!/^[ \t]+\S/.test(nextLine)) {
          break;
        }
        const trimmedNext = nextLine.trim();
        if (trimmedNext.startsWith("- ") || trimmedNext === "-") {
          i += 1;
          continue;
        }
        continuationParts.push(trimmedNext);
        i += 1;
      }
    }

    if (continuationParts.length > 0) {
      frontmatter[key] = continuationParts.join(" ").trim();
    }
  }

  return { frontmatter, content };
}

export function loadSkills(skillsDir = SKILLS_DIR) {
  if (!existsSync(skillsDir)) {
    return [];
  }

  const entries = readdirSync(skillsDir)
    .filter((entry) => {
      try {
        return statSync(join(skillsDir, entry)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.localeCompare(b));

  const skills = [];
  for (const entryName of entries) {
    const skillPath = join(skillsDir, entryName, "SKILL.md");
    if (!existsSync(skillPath)) {
      continue;
    }
    let raw;
    try {
      raw = readFileSync(skillPath, "utf8");
    } catch (err) {
      console.error(
        `[ok-prerelease-verification] Failed to read skill "${entryName}": ${err?.message || err}`
      );
      continue;
    }
    const { frontmatter, content } = parseSkillMarkdown(raw);
    skills.push({
      id: entryName,
      name: frontmatter.name || entryName,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      path: skillPath,
      content,
    });
  }

  return skills;
}

async function setup(ctx) {
  if (!ctx || !ctx.skill || typeof ctx.skill.transform !== "function") {
    return;
  }

  // Best-effort config bootstrap: create the commented template on first
  // load so the one supported setting is discoverable. Respects
  // OK_PRERELEASE_VERIFICATION_HOME, never overwrites an existing config.json, and must
  // never break plugin setup.
  try {
    ensureConfigFile(resolveDataRoot());
  } catch {
    // Bootstrap is best-effort only — swallow unexpected failures.
  }

  let skills;
  try {
    skills = loadSkills();
  } catch (err) {
    console.error(`[ok-prerelease-verification] Failed to scan skills directory: ${err?.message || err}`);
    return;
  }

  try {
    await ctx.skill.transform((draft) => {
      for (const skill of skills) {
        try {
          draft.add(skill);
        } catch (err) {
          console.error(
            `[ok-prerelease-verification] Failed to register skill "${skill.id}": ${err?.message || err}`
          );
        }
      }
    });
  } catch (err) {
    console.error(`[ok-prerelease-verification] Failed to transform skills: ${err?.message || err}`);
  }
}

export default {
  id: "ok-prerelease-verification",
  setup,
};
