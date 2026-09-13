// Heuristic, regex/scan-based source shrinkers.
// These are NOT full parsers — they use character scanning that tracks string
// state to avoid mangling comment-like sequences inside string literals, but
// edge cases (e.g. exotic regex literals, nested template expressions) can
// slip through. Good enough for reducing token count before sending code to
// an AI; not intended to be used as a build/minification step.

const LINE_COMMENT: Record<string, string[]> = {
  ".ts": ["//"], ".tsx": ["//"], ".js": ["//"], ".jsx": ["//"],
  ".java": ["//"], ".c": ["//"], ".cpp": ["//"], ".h": ["//"], ".hpp": ["//"],
  ".cs": ["//"], ".go": ["//"], ".rs": ["//"], ".swift": ["//"], ".kt": ["//"],
  ".php": ["//", "#"],
  ".py": ["#"], ".rb": ["#"], ".sh": ["#"], ".yml": ["#"], ".yaml": ["#"],
  ".toml": ["#"],
  ".sql": ["--"],
};

const BLOCK_COMMENT: Record<string, [string, string][]> = {
  ".ts": [["/*", "*/"]], ".tsx": [["/*", "*/"]], ".js": [["/*", "*/"]], ".jsx": [["/*", "*/"]],
  ".java": [["/*", "*/"]], ".c": [["/*", "*/"]], ".cpp": [["/*", "*/"]], ".h": [["/*", "*/"]],
  ".hpp": [["/*", "*/"]], ".cs": [["/*", "*/"]], ".go": [["/*", "*/"]], ".rs": [["/*", "*/"]],
  ".swift": [["/*", "*/"]], ".kt": [["/*", "*/"]], ".php": [["/*", "*/"]],
  ".css": [["/*", "*/"]], ".scss": [["/*", "*/"]],
  ".html": [["<!--", "-->"]], ".xml": [["<!--", "-->"]], ".vue": [["<!--", "-->"]],
};

const STRING_DELIMS_JS = new Set(['"', "'", "`"]);

/**
 * Strip comments from source code while tracking string literal state so
 * that comment-like sequences inside strings are left untouched.
 */
export function stripComments(content: string, ext: string): string {
  const lineComments = LINE_COMMENT[ext] || [];
  const blockComments = BLOCK_COMMENT[ext] || [];
  if (lineComments.length === 0 && blockComments.length === 0) return content;

  const isJsLike = [".ts", ".tsx", ".js", ".jsx"].includes(ext);
  let out = "";
  let i = 0;
  let inString: string | null = null;

  while (i < content.length) {
    const ch = content[i];

    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < content.length) {
          out += content[i + 1];
          i += 2;
          continue;
        }
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }

    if (isJsLike && STRING_DELIMS_JS.has(ch)) {
      inString = ch;
      out += ch;
      i++;
      continue;
    }
    if (!isJsLike && (ch === '"' || ch === "'")) {
      inString = ch;
      out += ch;
      i++;
      continue;
    }

    let matchedBlock = false;
    for (const [start, end] of blockComments) {
      if (content.startsWith(start, i)) {
        const endIdx = content.indexOf(end, i + start.length);
        i = endIdx === -1 ? content.length : endIdx + end.length;
        matchedBlock = true;
        break;
      }
    }
    if (matchedBlock) continue;

    let matchedLine = false;
    for (const prefix of lineComments) {
      if (content.startsWith(prefix, i)) {
        const nl = content.indexOf("\n", i);
        i = nl === -1 ? content.length : nl;
        matchedLine = true;
        break;
      }
    }
    if (matchedLine) continue;

    out += ch;
    i++;
  }

  return out;
}

/** Collapse 2+ consecutive blank lines into one, and trim trailing whitespace per line. */
export function collapseWhitespace(content: string): string {
  return content
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const CURLY_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".java", ".c", ".cpp", ".h", ".hpp",
  ".cs", ".go", ".rs", ".swift", ".kt", ".php",
]);

const SIGNATURE_HINT =
  /\b(class|interface|enum|namespace|module)\b.*\{\s*$/.source +
  "|" +
  /\b(export\s+)?(default\s+)?(async\s+)?function\b[^{]*\{\s*$/.source +
  "|" +
  /=>\s*\{\s*$/.source +
  "|" +
  /^\s*(export\s+)?(public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*[\w$]+\s*\([^)]*\)\s*(:\s*[^{=]+)?\{\s*$/
    .source;

const SIGNATURE_HINT_RE = new RegExp(SIGNATURE_HINT);

/**
 * Best-effort "skeleton" transform: keeps top-level signatures (functions,
 * classes, interfaces, methods) and replaces their bodies with `{ ... }`.
 * This is a brace-depth scanner, not an AST — unusual formatting can confuse
 * it. It only runs on curly-brace languages and Python; other languages are
 * returned unchanged.
 */
export function skeletonize(content: string, ext: string): string {
  if (CURLY_EXTS.has(ext)) return skeletonizeCurly(content);
  if (ext === ".py") return skeletonizePython(content);
  return content;
}

const CONTAINER_HINT = /\b(class|interface|enum|namespace|module)\b/;

function findMatchingBrace(lines: string[], startIdx: number): number {
  let depth = 1;
  let j = startIdx + 1;
  while (j < lines.length && depth > 0) {
    for (const ch of lines[j]) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      if (depth === 0) break;
    }
    j++;
  }
  return j;
}

function skeletonizeCurly(content: string): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    const looksLikeSignature =
      trimmed.endsWith("{") &&
      SIGNATURE_HINT_RE.test(trimmed) &&
      !trimmed.startsWith("if") &&
      !trimmed.startsWith("for") &&
      !trimmed.startsWith("while") &&
      !trimmed.startsWith("switch") &&
      !trimmed.startsWith("} else");

    if (looksLikeSignature) {
      const closeIdx = findMatchingBrace(lines, i);
      const isContainer = CONTAINER_HINT.test(trimmed);

      out.push(line);
      if (isContainer) {
        const innerLines = lines.slice(i + 1, closeIdx - 1);
        const innerSkeleton = skeletonizeCurly(innerLines.join("\n"));
        out.push(innerSkeleton);
      } else {
        const indent = line.match(/^\s*/)?.[0] ?? "";
        out.push(`${indent}  /* ... */`);
      }
      if (closeIdx - 1 < lines.length) {
        out.push(lines[closeIdx - 1]);
      }
      i = closeIdx;
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join("\n");
}

function skeletonizePython(content: string): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let i = 0;

  const indentOf = (s: string) => (s.match(/^[ \t]*/)?.[0] ?? "").length;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    const isClass = /^class\s+\w/.test(trimmed);
    const isDef = /^(async\s+def|def)\s+\w/.test(trimmed);

    if (isClass || isDef) {
      out.push(line);
      const baseIndent = indentOf(line);
      let j = i + 1;
      let sawBody = false;
      const bodyLines: string[] = [];
      while (j < lines.length) {
        const next = lines[j];
        if (next.trim() === "") { bodyLines.push(next); j++; continue; }
        if (indentOf(next) <= baseIndent) break;
        sawBody = true;
        bodyLines.push(next);
        j++;
      }
      if (sawBody) {
        if (isClass) {
          out.push(skeletonizePython(bodyLines.join("\n")));
        } else {
          out.push(`${" ".repeat(baseIndent + 4)}...`);
        }
      }
      i = j;
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join("\n");
}
