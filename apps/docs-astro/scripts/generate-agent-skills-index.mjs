/**
 * Build Agent Skills Discovery index + publish SKILL.md under
 * apps/docs-astro/public/.well-known/agent-skills/.
 *
 * Reads repo `skills/product` only — does not touch apps/docs.
 * Run: node scripts/generate-agent-skills-index.mjs  (from apps/docs-astro/)
 *
 * @see https://github.com/cloudflare/agent-skills-discovery-rfc
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const astroRoot = path.resolve(__dirname, "..");

function findRepoRoot() {
  let dir = astroRoot;
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, "skills", "product")) ||
      fs.existsSync(path.join(dir, ".cursor", "skills"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(__dirname, "../../..");
}

const repoRoot = findRepoRoot();
const skillsRoot = path.join(repoRoot, "skills/product");
const publicSkillsRoot = path.join(astroRoot, "public/.well-known/agent-skills");
const outFile = path.join(astroRoot, "src/generated/agent-skills-index.json");
const SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

function parseSkillFrontmatter(content) {
  if (!content.startsWith("---")) {
    return { name: null, description: "" };
  }
  const end = content.indexOf("\n---", 3);
  if (end === -1) {
    return { name: null, description: "" };
  }
  const fm = content.slice(3, end);

  const nameRaw = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const name =
    nameRaw && (nameRaw.startsWith('"') || nameRaw.startsWith("'"))
      ? nameRaw.slice(1, -1)
      : nameRaw;

  let d = parseDescriptionFromYamlBody(fm).trim();
  if (d.length > 1024) {
    d = `${d.slice(0, 1021).replace(/\s+\S*$/, "").trim()}…`;
  }
  return { name, description: d };
}

/** @param {string} fm — YAML frontmatter without outer --- */
function parseDescriptionFromYamlBody(fm) {
  const lines = fm.split(/\r?\n/);
  const descLine = lines.findIndex((l) => /^description:\s*>-\s*$/.test(l));
  if (descLine !== -1) {
    const parts = [];
    for (let i = descLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^  /.test(line)) {
        parts.push(line.replace(/^  /, ""));
      } else if (line.trim() === "") {
        continue;
      } else {
        break;
      }
    }
    return parts.join(" ").trim();
  }
  const one = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? "";
  return one.replace(/^["']|["']$/g, "");
}

function main() {
  if (!fs.existsSync(skillsRoot)) {
    const empty = { $schema: SCHEMA, skills: [] };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `${JSON.stringify(empty, null, 2)}\n`, "utf8");
    console.warn("[agent-skills] No skills/product — wrote empty index.");
    return;
  }

  const skills = [];
  const dirs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const dir of dirs) {
    const skillMd = path.join(skillsRoot, dir, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;

    const content = fs.readFileSync(skillMd);
    const text = content.toString("utf8");
    const parsed = parseSkillFrontmatter(text);
    const name = parsed.name || dir;
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      console.warn(`[agent-skills] Skip invalid name "${name}" (${skillMd})`);
      continue;
    }

    const hashHex = crypto.createHash("sha256").update(content).digest("hex");
    const digest = `sha256:${hashHex}`;

    const destDir = path.join(publicSkillsRoot, name);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(skillMd, path.join(destDir, "SKILL.md"));

    skills.push({
      name,
      type: "skill-md",
      description:
        parsed.description ||
        `Agent skill published from the ClawQL repository (${name}).`,
      url: `/.well-known/agent-skills/${name}/SKILL.md`,
      digest,
    });
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  const index = { $schema: SCHEMA, skills };
  const body = `${JSON.stringify(index, null, 2)}\n`;

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, body, "utf8");
  console.log(
    `[agent-skills] Wrote ${skills.length} skill(s) to src/generated/agent-skills-index.json`,
  );

  fs.mkdirSync(publicSkillsRoot, { recursive: true });
  fs.writeFileSync(path.join(publicSkillsRoot, "index.json"), body, "utf8");
  console.log(
    `[agent-skills] Wrote ${path.relative(repoRoot, path.join(publicSkillsRoot, "index.json"))}`,
  );
}

main();
