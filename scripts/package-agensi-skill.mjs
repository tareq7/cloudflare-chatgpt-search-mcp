#!/usr/bin/env node
/**
 * Agensi Skill Packager
 *
 * Validates the SKILL.md structure against the Agensi.io 8-point security requirements
 * and packages the skill directory into a submission-ready standard ZIP archive in dist/.
 *
 * Uses a pure Node.js ZIP archiver to ensure RFC-compliant POSIX forward-slash paths
 * across Windows, macOS, and Linux, eliminating backslash corruption on Unix unpackers.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join, relative, sep } from "node:path";
import zlib from "node:zlib";

const SKILL_DIR = resolve("skills/cloudflare-search-mcp");
const DIST_DIR = resolve("dist");
const OUTPUT_ZIP = join(DIST_DIR, "cloudflare-search-mcp-skill.zip");
import {ALL_TOOL_NAMES} from "../src/catalog.js";
// Every catalog tool: production may run TOOL_PROFILE=full, and a server lists only its profile's tools.
const EXPECTED_TOOLS = ALL_TOOL_NAMES;

console.log("==> Validating Agensi.io Skill Package...");

// Check 1: SKILL.md exists
const skillMdPath = join(SKILL_DIR, "SKILL.md");
if (!existsSync(skillMdPath)) {
  console.error("FAIL: SKILL.md not found at", skillMdPath);
  process.exit(1);
}

// Check 2: Frontmatter validation
const content = readFileSync(skillMdPath, "utf-8");
const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
if (!frontmatterMatch) {
  console.error("FAIL: SKILL.md missing valid YAML frontmatter delimiters (---)");
  process.exit(1);
}

const frontmatter = frontmatterMatch[1];
const requiredFields = ["name", "description", "license", "compatibility", "allowed-tools"];
for (const field of requiredFields) {
  if (!frontmatter.includes(field + ":")) {
    console.error(`FAIL: Missing required frontmatter field '${field}'`);
    process.exit(1);
  }
}

// Check 3: Allowed tools exactly match server implementation (exact names, not substrings)
const allowedBlock = frontmatter.match(/^allowed-tools:[ \t]*\r?\n((?:[ \t]+-[^\r\n]*(?:\r?\n|$))*)/m);
if (!allowedBlock) {
  console.error("FAIL: SKILL.md allowed-tools must be a YAML list");
  process.exit(1);
}
const allowedTools = allowedBlock[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim());
const allowedSet = new Set(allowedTools);
if (allowedSet.size !== allowedTools.length) {
  console.error("FAIL: SKILL.md allowed-tools contains duplicate entries");
  process.exit(1);
}
for (const tool of EXPECTED_TOOLS) {
  if (!allowedSet.has(tool)) {
    console.error(`FAIL: SKILL.md allowed-tools missing registered server tool '${tool}'`);
    process.exit(1);
  }
}
for (const tool of allowedTools) {
  if (!EXPECTED_TOOLS.includes(tool)) {
    console.error(`FAIL: SKILL.md allowed-tools lists unregistered tool '${tool}'`);
    process.exit(1);
  }
}

// Check 4: Verify tool names in code blocks (catch camelCase helpers and retired tools)
const invalidToolPatterns = [
  { pattern: /\bfetchPage\s*\(/, correct: "fetch_page(" },
  { pattern: /\bmultiSearch\s*\(/, correct: "deep_search(" },
  { pattern: /\bsearchWeb\s*\(/, correct: "web_search(" },
  { pattern: /\bgithubSearch\s*\(/, correct: "github_search(" },
  { pattern: /\bmulti_search\s*\(/, correct: "deep_search(" },
  { pattern: /(?<![\w-])search\(/, correct: "web_search(" },
];

function scanDirForInvalidToolCalls(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      scanDirForInvalidToolCalls(fullPath);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      const text = readFileSync(fullPath, "utf-8");
      for (const { pattern, correct } of invalidToolPatterns) {
        if (pattern.test(text)) {
          console.error(`FAIL: ${relative(SKILL_DIR, fullPath)} contains invalid tool call syntax. Use '${correct}'`);
          process.exit(1);
        }
      }
    }
  }
}
scanDirForInvalidToolCalls(SKILL_DIR);

// Check 5: Secrets scan (Agensi check 4) over every file that will be packaged
const sensitivePatterns = [
  /sk-[a-zA-Z0-9]{20,}/,
  /gh[pousr]_[a-zA-Z0-9]{20,}/,
  /github_pat_[a-zA-Z0-9_]{20,}/,
  /tvly-[a-zA-Z0-9_-]{20,}/,
  /jina_[a-zA-Z0-9]{20,}/,
  /bearer\s+eyJ[a-zA-Z0-9_-]{20,}/i,
];
const filesToPack = collectFiles(SKILL_DIR);
for (const file of filesToPack) {
  const text = file.data.toString("utf8");
  for (const pattern of sensitivePatterns) {
    if (pattern.test(text)) {
      console.error(`FAIL: Potential hardcoded secret found in ${file.relPath}`);
      process.exit(1);
    }
  }
}

console.log("==> Pre-submission validation passed 100%.");

if (!existsSync(DIST_DIR)) {
  mkdirSync(DIST_DIR, { recursive: true });
}

// Pure Node.js RFC 1951/ZIP archiver with strict forward-slash POSIX paths
function collectFiles(dir, baseDir = dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  let files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files = files.concat(collectFiles(fullPath, baseDir));
    } else if (entry.isFile()) {
      const relPath = relative(baseDir, fullPath).split(sep).join("/");
      files.push({ relPath, data: readFileSync(fullPath) });
    }
  }
  // Stable order keeps the archive reproducible across file systems.
  return files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

// Fixed DOS timestamp (1980-01-01 00:00:00), the earliest valid value, for reproducible archives.
const DOS_TIME = 0;
const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;

function createZipArchive(files, outputPath) {
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const crc = zlib.crc32(file.data);
    const compressed = zlib.deflateRawSync(file.data);

    // Local file header (30 bytes + nameBuf.length)
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4);         // version needed: 2.0
    local.writeUInt16LE(0x0800, 6);     // flags: UTF-8 (bit 11)
    local.writeUInt16LE(8, 8);          // compression method: 8 (deflate)
    local.writeUInt16LE(DOS_TIME, 10);  // time
    local.writeUInt16LE(DOS_DATE, 12);  // date
    local.writeUInt32LE(crc, 14);       // crc-32
    local.writeUInt32LE(compressed.length, 18); // comp size
    local.writeUInt32LE(file.data.length, 22);   // uncomp size
    local.writeUInt16LE(nameBuf.length, 26);     // name len
    local.writeUInt16LE(0, 28);                  // extra len
    nameBuf.copy(local, 30);

    // Central directory header (46 bytes + nameBuf.length)
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(20, 4);          // version made by
    central.writeUInt16LE(20, 6);          // version needed
    central.writeUInt16LE(0x0800, 8);      // flags: UTF-8
    central.writeUInt16LE(8, 10);          // compression
    central.writeUInt16LE(DOS_TIME, 12);   // time
    central.writeUInt16LE(DOS_DATE, 14);   // date
    central.writeUInt32LE(crc, 16);        // crc-32
    central.writeUInt32LE(compressed.length, 20); // comp size
    central.writeUInt32LE(file.data.length, 24);   // uncomp size
    central.writeUInt16LE(nameBuf.length, 28);     // name len
    central.writeUInt16LE(0, 30);                  // extra len
    central.writeUInt16LE(0, 32);                  // comment len
    central.writeUInt16LE(0, 34);                  // disk start
    central.writeUInt16LE(0, 36);                  // internal attrs
    central.writeUInt32LE(0, 38);                  // external attrs
    central.writeUInt32LE(offset, 42);             // local header offset
    nameBuf.copy(central, 46);

    localHeaders.push(local, compressed);
    centralHeaders.push(central);
    offset += local.length + compressed.length;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const c of centralHeaders) centralSize += c.length;

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);               // disk number
  eocd.writeUInt16LE(0, 6);               // disk with central dir
  eocd.writeUInt16LE(files.length, 8);    // entries on this disk
  eocd.writeUInt16LE(files.length, 10);   // total entries
  eocd.writeUInt32LE(centralSize, 12);    // central dir size
  eocd.writeUInt32LE(centralOffset, 16);  // central dir offset
  eocd.writeUInt16LE(0, 20);              // comment length

  writeFileSync(outputPath, Buffer.concat([...localHeaders, ...centralHeaders, eocd]));
}

console.log("==> Packaging into:", OUTPUT_ZIP);
createZipArchive(filesToPack, OUTPUT_ZIP);

// Verify ZIP entry formatting
const packedBuffer = readFileSync(OUTPUT_ZIP);
let eocdOffset = -1;
for (let i = packedBuffer.length - 22; i >= 0; i--) {
  if (packedBuffer.readUInt32LE(i) === 0x06054b50) {
    eocdOffset = i;
    break;
  }
}
if (eocdOffset === -1) {
  console.error("FAIL: Created ZIP is missing valid EOCD marker");
  process.exit(1);
}

const totalEntries = packedBuffer.readUInt16LE(eocdOffset + 10);
const cdOffset = packedBuffer.readUInt32LE(eocdOffset + 16);
let p = cdOffset;
const entryNames = [];
for (let i = 0; i < totalEntries; i++) {
  if (packedBuffer.readUInt32LE(p) !== 0x02014b50) break;
  const nameLen = packedBuffer.readUInt16LE(p + 28);
  const extraLen = packedBuffer.readUInt16LE(p + 30);
  const commentLen = packedBuffer.readUInt16LE(p + 32);
  const name = packedBuffer.toString("utf8", p + 46, p + 46 + nameLen);
  if (name.includes("\\")) {
    console.error(`FAIL: ZIP entry '${name}' contains backslash path separator! Must be forward slash.`);
    process.exit(1);
  }
  entryNames.push(name);
  p += 46 + nameLen + extraLen + commentLen;
}

if (!entryNames.includes("SKILL.md")) {
  console.error("FAIL: ZIP root is missing SKILL.md");
  process.exit(1);
}

console.log(`==> Skill package verified successfully (${entryNames.length} entries, all POSIX '/'):`);
for (const entry of entryNames) {
  console.log(`    - ${entry}`);
}
console.log("==> Skill package successfully created:", OUTPUT_ZIP);
