#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import fg from "fast-glob";
import ignoreLib from "ignore";
import { encode } from "gpt-tokenizer";
import chalk from "chalk";
import { stripComments, collapseWhitespace, skeletonize } from "./compact.js";

interface Options {
  path: string;
  output: string;
  format: "md" | "txt" | "both";
  maxFileSize: number;
  include?: string;
  exclude?: string;
  noGitignore: boolean;
}

const DEFAULT_IGNORES = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/.venv/**",
  "**/venv/**",
  "**/__pycache__/**",
  "**/*.lock",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/.DS_Store",
];

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svg",
  ".pdf", ".zip", ".tar", ".gz", ".rar", ".7z",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".mp3", ".mp4", ".mov", ".avi", ".wav",
  ".exe", ".dll", ".so", ".dylib", ".bin",
  ".sqlite", ".db",
]);

const LANG_MAP: Record<string, string> = {
  ".ts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "jsx",
  ".py": "python", ".rb": "ruby", ".go": "go", ".rs": "rust",
  ".java": "java", ".c": "c", ".cpp": "cpp", ".h": "c", ".hpp": "cpp",
  ".cs": "csharp", ".php": "php", ".swift": "swift", ".kt": "kotlin",
  ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".toml": "toml",
  ".md": "markdown", ".html": "html", ".css": "css", ".scss": "scss",
  ".sh": "bash", ".sql": "sql", ".xml": "xml", ".vue": "vue",
};

function parseSize(input: string): number {
  const m = /^(\d+)(kb|mb|b)?$/i.exec(input.trim());
  if (!m) return Number(input) || 100_000;
  const num = Number(m[1]);
  const unit = (m[2] || "b").toLowerCase();
  if (unit === "kb") return num * 1024;
  if (unit === "mb") return num * 1024 * 1024;
  return num;
}

function loadGitignore(rootDir: string) {
  const ig = ignoreLib();
  const gitignorePath = path.join(rootDir, ".gitignore");
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, "utf-8"));
  }
  return ig;
}

function buildTree(files: string[], rootDir: string): string {
  interface Node {
    [key: string]: Node;
  }
  const root: Node = {};
  for (const file of files) {
    const rel = path.relative(rootDir, file);
    const parts = rel.split(path.sep);
    let cur = root;
    for (const part of parts) {
      cur[part] = cur[part] || {};
      cur = cur[part];
    }
  }

  function render(node: Node, prefix: string): string {
    const keys = Object.keys(node).sort((a, b) => {
      const aIsDir = Object.keys(node[a]).length > 0;
      const bIsDir = Object.keys(node[b]).length > 0;
      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
      return a.localeCompare(b);
    });
    let out = "";
    keys.forEach((key, idx) => {
      const isLast = idx === keys.length - 1;
      const connector = isLast ? "└── " : "├── ";
      out += `${prefix}${connector}${key}\n`;
      const childKeys = Object.keys(node[key]);
      if (childKeys.length > 0) {
        const childPrefix = prefix + (isLast ? "    " : "│   ");
        out += render(node[key], childPrefix);
      }
    });
    return out;
  }

  return render(root, "");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function main() {
  const program = new Command();
  program
    .name("contextcraft")
    .description("Scan a codebase and produce a single file for pasting into an AI's context window.")
    .argument("[path]", "Path to the project to scan", ".")
    .option("-o, --output <name>", "Output file base name (no extension)", "context")
    .option("-f, --format <format>", "Output format: md, txt, or both", "md")
    .option("--max-file-size <size>", "Skip files larger than this (e.g. 100kb, 1mb)", "100kb")
    .option("--include <glob>", "Only include files matching this glob (e.g. \"src/**/*.ts\")")
    .option("--exclude <glob>", "Additional glob(s) to exclude, comma-separated")
    .option("--no-gitignore", "Do not respect .gitignore")
    .option("--no-compact", "Keep comments and original whitespace (compact is on by default)")
    .option("--skeleton", "Replace function/class bodies with '...' to drastically cut tokens (signatures only)")
    .action(async (targetPath: string, opts: any) => {
      const rootDir = path.resolve(targetPath);
      if (!fs.existsSync(rootDir)) {
        console.error(chalk.red(`Path not found: ${rootDir}`));
        process.exit(1);
      }

      const maxFileSize = parseSize(opts.maxFileSize);
      const format = (opts.format as string).toLowerCase();
      if (!["md", "txt", "both"].includes(format)) {
        console.error(chalk.red(`Invalid format: ${format}. Use md, txt, or both.`));
        process.exit(1);
      }

      console.log(chalk.cyan(`Scanning ${rootDir} ...`));

      const excludePatterns = [...DEFAULT_IGNORES];
      if (opts.exclude) {
        excludePatterns.push(...String(opts.exclude).split(",").map((s) => s.trim()));
      }

      const includePattern = opts.include ? opts.include : "**/*";

      let entries = await fg(includePattern, {
        cwd: rootDir,
        dot: false,
        onlyFiles: true,
        ignore: excludePatterns,
        absolute: true,
      });

      if (opts.gitignore !== false) {
        const ig = loadGitignore(rootDir);
        entries = entries.filter((f) => {
          const rel = path.relative(rootDir, f);
          return !ig.ignores(rel);
        });
      }

      const included: { file: string; size: number }[] = [];
      const skipped: { file: string; reason: string }[] = [];

      for (const file of entries) {
        const ext = path.extname(file).toLowerCase();
        const stat = fs.statSync(file);
        if (BINARY_EXTENSIONS.has(ext)) {
          skipped.push({ file, reason: "binary" });
          continue;
        }
        if (stat.size > maxFileSize) {
          skipped.push({ file, reason: `too large (${formatBytes(stat.size)})` });
          continue;
        }
        included.push({ file, size: stat.size });
      }

      included.sort((a, b) => a.file.localeCompare(b.file));

      const tree = buildTree(included.map((f) => f.file), rootDir);

      let body = "";
      let rawCharCount = 0;
      let finalCharCount = 0;
      for (const { file } of included) {
        const rel = path.relative(rootDir, file);
        const ext = path.extname(file).toLowerCase();
        const lang = LANG_MAP[ext] || "";
        let content: string;
        try {
          content = fs.readFileSync(file, "utf-8");
        } catch {
          skipped.push({ file, reason: "unreadable (binary?)" });
          continue;
        }
        rawCharCount += content.length;

        if (opts.compact !== false) {
          content = stripComments(content, ext);
          content = collapseWhitespace(content);
        }
        if (opts.skeleton) {
          content = skeletonize(content, ext);
        }
        finalCharCount += content.length;

        body += `\n### ${rel}\n\n\`\`\`${lang}\n${content}\n\`\`\`\n`;
      }

      const totalSize = included.reduce((sum, f) => sum + f.size, 0);
      const modeLabel = opts.skeleton
        ? "skeleton (signatures only)"
        : opts.compact !== false
        ? "compact (comments/whitespace stripped)"
        : "full (unmodified)";
      const header =
        `# Codebase context: ${path.basename(rootDir)}\n\n` +
        `- Files included: ${included.length}\n` +
        `- Files skipped: ${skipped.length}\n` +
        `- Total size: ${formatBytes(totalSize)}\n` +
        `- Mode: ${modeLabel}\n\n` +
        `## Directory structure\n\n\`\`\`\n${tree}\`\`\`\n\n` +
        `## File contents\n`;

      const fullOutput = header + body;
      const tokenCount = encode(fullOutput).length;

      const writeFile = (ext: string) => {
        const outPath = path.resolve(`${opts.output}.${ext}`);
        fs.writeFileSync(outPath, fullOutput, "utf-8");
        return outPath;
      };

      const written: string[] = [];
      if (format === "md" || format === "both") written.push(writeFile("md"));
      if (format === "txt" || format === "both") written.push(writeFile("txt"));

      console.log(chalk.green(`\n✔ Scan complete`));
      console.log(`  Files included: ${chalk.bold(String(included.length))}`);
      console.log(`  Files skipped:  ${chalk.bold(String(skipped.length))}`);
      console.log(`  Total size:     ${chalk.bold(formatBytes(totalSize))}`);
      console.log(`  Mode:           ${chalk.bold(modeLabel)}`);
      if (rawCharCount > 0 && finalCharCount < rawCharCount) {
        const pct = Math.round((1 - finalCharCount / rawCharCount) * 100);
        console.log(`  Size reduction: ${chalk.bold(`${pct}%`)} vs. unmodified source`);
      }
      console.log(`  Estimated tokens: ${chalk.bold(tokenCount.toLocaleString())}`);
      written.forEach((p) => console.log(`  Written: ${chalk.underline(p)}`));

      if (tokenCount > 150_000) {
        console.log(chalk.yellow(`\n⚠ Output is large (${tokenCount.toLocaleString()} tokens). Consider --include or --exclude to narrow scope.`));
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(chalk.red(err));
  process.exit(1);
});
