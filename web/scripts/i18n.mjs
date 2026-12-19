#!/usr/bin/env node
// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Finds user-visible English text that is hard-coded in the UI, and moves it
 * into src/i18n/locales/en.json behind `t()` calls.
 *
 *   node scripts/i18n.mjs scan [--total]          per-file counts, largest first
 *   node scripts/i18n.mjs plan <file>             findings with ids, one per line
 *   node scripts/i18n.mjs apply <file> <map> --ns <prefix>
 *   node scripts/i18n.mjs keys                    t() keys missing from en.json,
 *                                                 and locale files out of sync
 *
 * A map has one line per finding: `id<TAB>key<TAB>english`. The key gets the
 * `--ns` prefix unless it starts with `common.` or `=` (absolute). An empty
 * english column keeps the original text. Placeholders in the english text
 * must match the ones `plan` printed. Lines starting with `#` are ignored.
 * A key of `!ignore` marks the finding with an `i18n-ignore` comment instead.
 *
 * Put `// i18n-ignore` on the line above text that must stay as-is (field
 * names, kubectl commands, product names). `scan` leaves out strings that
 * are en.json keys, URLs, paths, image references and colors.
 */
import fs from "node:fs";
import path from "node:path";

import ts from "typescript";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const LOCALES = path.join(SRC, "i18n", "locales");
const EN = path.join(LOCALES, "en.json");

/** JSX attributes and object keys whose string values are shown to people. */
const TEXT_KEYS = new Set([
  "title", "aria-label", "ariaLabel", "placeholder", "alt", "label", "description", "desc",
  "heading", "subtitle", "subheading", "tooltip", "hint", "helperText", "emptyMessage",
  "emptyTitle", "emptyDescription", "confirmLabel", "cancelLabel", "confirmText", "message",
  "detail", "caption", "summary", "text", "shortLabel", "actionLabel", "aria-description",
  "errorTitle", "loadingText", "successMessage", "body", "tip", "headline", "cta", "explanation", "suggestion", "remediation", "why", "impact", "tagline", "filterPlaceholder", "searchPlaceholder", "aria-roledescription", "sub", "subtext"
]);

/** Prop names ending like these are text too, e.g. emptyLabel, idleLabel. */
const TEXT_SUFFIX = /^[a-z]\w*(Label|Title|Text|Message|Placeholder|Description|Hint|Tooltip)$/;
/** JSX-only text attributes; as object keys these usually hold data. */
const JSX_TEXT_KEYS = new Set(["content", "eyebrow"]);
const isTextKey = (name, jsx) => TEXT_KEYS.has(name) || TEXT_SUFFIX.test(name) || (jsx && JSX_TEXT_KEYS.has(name));

/** State setters whose argument is shown to people, e.g. setLocalPortError("…"). */
const TEXT_SETTER = /^set\w*(Error|Message|Text|Label|Title|Status|Hint|Warning|Notice|Description)$/;

const TOAST_CALLS = /^(kubeToast|toast)(\.(success|error|info|warning|warn|loading|message|apiError|action))?$/;

/** Files that hold data or fixtures rather than UI copy. */
const SKIP = [
  /__tests__/, /\.test\.tsx?$/, /\.d\.ts$/, /^src\/lib\/demo-data/, /^src\/i18n\//,
  /^src\/test-setup\.ts$/, /^src\/types\//, /^src\/workers\//,
];

const hasWords = (s) => /[A-Za-z]{2,}/.test(s);

/** Tailwind class lists, not text. */
const CLASSY = (s) => /-/.test(s) && s.trim().split(/\s+/).every((w) => /^[a-z0-9:/[\].%!-]+$/.test(w));

/** Kubernetes kinds and other CamelCase identifiers, e.g. ClusterRoleBinding. */
const KIND = /^[A-Z][a-z]+(?:[A-Z][a-z]+)+s?$/;

/** URLs, paths and image references (registry.example.com/tools:1.2), and colors. */
const REF = (s) => !/\s/.test(s) && (/^(https?:\/\/|\/)/.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+[/:]/i.test(s) || /^#[0-9a-f]{3,8}$/i.test(s));

/**
 * The keys of en.json, plural ones by their base too (projects.scope.note
 * for note_one and note_other): a string that is one is looked up with t()
 * where it is shown.
 */
let enKeys;
function isKey(s) {
  if (!enKeys) {
    enKeys = new Set();
    const walkKeys = (o, prefix) => {
      for (const [k, v] of Object.entries(o)) {
        const full = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object") walkKeys(v, full);
        else enKeys.add(full).add(full.replace(/_(zero|one|two|few|many|other)$/, ""));
      }
    };
    walkKeys(JSON.parse(fs.readFileSync(EN, "utf8")), "");
  }
  return enKeys.has(s);
}

/** Names that read the same in every language. */
const NAMES = /^(Kube|Glass|KubeGlass|GitHub|GitLab|Helm|Argo CD|Argo Rollouts|Flux|Prometheus|Alertmanager|Grafana|Slack|kubectl|kubeconfig|k9s|YAML|JSON|PromQL|Trivy|Kyverno|Gatekeeper|OpenShift)$/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

function parse(file) {
  const text = fs.readFileSync(file, "utf8");
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function ignored(sf, node) {
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
  const lines = sf.text.split("\n");
  return /i18n-ignore/.test(lines[line - 1] ?? "") || /i18n-ignore/.test(lines[line] ?? "");
}

const isStringy = (e) => e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e));

/** Name for a `{{param}}` taken from the expression it stands for. */
function paramName(expr, sf) {
  let e = expr;
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const last = e.name.text;
    if (last === "length") return "count";
    return last;
  }
  if (ts.isCallExpression(e)) {
    const callee = e.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(sf);
    if (/^(toLocaleString|toFixed|toString|format\w*)$/.test(name) && ts.isPropertyAccessExpression(callee)) {
      return paramName(callee.expression, sf);
    }
    if (e.arguments.length === 1) return paramName(e.arguments[0], sf);
    return "value";
  }
  if (ts.isElementAccessExpression(e)) return paramName(e.expression, sf);
  return "value";
}

/** Expressions safe to pass as a param: no JSX, no string literals with words. */
function isSimpleExpr(expr) {
  let ok = true;
  const visit = (n) => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) ok = false;
    else if (isStringy(n) && hasWords(n.text ?? n.getText())) ok = false;
    else if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) ok = false;
    else ts.forEachChild(n, visit);
  };
  visit(expr);
  return ok;
}

/** Builds a message template and param list from template-literal or run parts. */
function buildMessage(parts, sf) {
  const used = new Map();
  const params = [];
  let msg = "";
  for (const p of parts) {
    if (typeof p === "string") { msg += p; continue; }
    let name = paramName(p, sf).replace(/[^A-Za-z0-9_]/g, "") || "value";
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    if (n > 1) name = `${name}${n}`;
    params.push({ name, expr: p.getText(sf) });
    msg += `{{${name}}}`;
  }
  return { msg, params };
}

function templateParts(expr) {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  const parts = [expr.head.text];
  for (const span of expr.templateSpans) parts.push(span.expression, span.literal.text);
  return parts;
}

const ENTITIES = { amp: "&", apos: "'", quot: '"', lt: "<", gt: ">", nbsp: "\u00a0", middot: "·", rarr: "→", larr: "←", hellip: "…", mdash: "—", ndash: "–", times: "×", bull: "•" };

/** Collapses JSX whitespace the way React renders it and decodes entities. */
function jsxCollapse(s) {
  return s
    .replace(/\s*\n\s*/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e] ?? m;
    });
}

function enclosingFunction(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return p;
  }
  return null;
}

/**
 * Returns findings: { id, kind, start, end, msg, params, replace(key) }.
 * `replace` returns the source text that takes the finding's place.
 */
export function findings(sf) {
  const out = [];
  const add = (node, kind, start, end, msg, params, replace) => {
    if (!hasWords(msg.replace(/\{\{\w+\}\}/g, "")) || NAMES.test(msg.trim()) || KIND.test(msg.trim()) || CLASSY(msg) || REF(msg.trim()) || isKey(msg.trim()) || ignored(sf, node)) return;
    // Returned strings and setter arguments are only text when they read like a sentence.
    if ((kind === "return" || kind.startsWith("call:")) && !(/^[A-Z]/.test(msg.trim()) && /\s/.test(msg.trim()))) return;
    const { line, character } = sf.getLineAndCharacterOfPosition(start);
    // Where an `i18n-ignore` comment can go for this finding.
    const ignoreAt = kind === "jsx" ? { pos: start, text: "{/* i18n-ignore */}" }
      : kind.startsWith("attr:") ? { pos: node.getStart(sf), text: "/* i18n-ignore */ " }
        : { pos: start, text: "/* i18n-ignore */ " };
    // Keep spaces around a string value (e.g. ` matching "${q}"`): the message is trimmed.
    const lead = /^\s*/.exec(msg)[0];
    const trail = /\s*$/.exec(msg)[0];
    const keepSpace = kind !== "jsx" && replace && (lead || trail);
    const wrapped = keepSpace
      ? (key) => {
        const expr = replace(key);
        return expr.startsWith("{") || expr.startsWith("get ") ? expr : `\`${lead}\${${expr}}${trail}\``;
      }
      : replace;
    out.push({ id: `L${line + 1}C${character + 1}`, line: line + 1, kind, start, end, msg: msg.trim(), params, replace: wrapped, ignoreAt });
  };
  const call = (key, params) => {
    if (!params.length) return `t("${key}")`;
    const obj = params.map((p) => (p.expr === p.name ? p.name : `${p.name}: ${p.expr}`)).join(", ");
    return `t("${key}", { ${obj} })`;
  };
  /** String-ish expression (literal, template, or conditional of them) at a value position. */
  const addValue = (node, kind, expr, wrap) => {
    if (!expr) return;
    if (ts.isParenthesizedExpression(expr)) return addValue(node, kind, expr.expression, wrap);
    if (ts.isConditionalExpression(expr)) {
      addValue(node, kind, expr.whenTrue, (c) => c);
      addValue(node, kind, expr.whenFalse, (c) => c);
      return;
    }
    if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
      addValue(node, kind, expr.right, (c) => c);
      return;
    }
    if (!isStringy(expr)) return;
    const parts = templateParts(expr);
    if (parts.some((p) => typeof p !== "string" && !isSimpleExpr(p))) {
      add(expr, `${kind}!manual`, expr.getStart(sf), expr.end, buildMessage(parts, sf).msg, [], null);
      return;
    }
    const { msg, params } = buildMessage(parts, sf);
    add(expr, kind, expr.getStart(sf), expr.end, msg, params, (key) => wrap(call(key, params)));
  };

  const visitChildren = (children) => {
    // Group runs of text and simple expressions between elements into one message.
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const texts = run.filter(ts.isJsxText);
      if (texts.some((t) => hasWords(t.text))) {
        const parts = run.map((c) => (ts.isJsxText(c) ? jsxCollapse(c.text) : c.expression));
        const first = run[0];
        const last = run[run.length - 1];
        const lead = ts.isJsxText(first) ? /^\s*/.exec(first.text)[0] : "";
        const trail = ts.isJsxText(last) ? /\s*$/.exec(last.text)[0] : "";
        const start = first.getStart(sf) + (ts.isJsxText(first) ? 0 : 0);
        // Trim the message but keep the original surrounding whitespace in the source.
        const built = buildMessage(parts, sf);
        const leadMsg = /^\s*/.exec(built.msg)[0].length;
        const msg = built.msg.slice(leadMsg).replace(/\s+$/, "");
        const node = texts.find((t) => hasWords(t.text));
        add(node, "jsx", ts.isJsxText(first) ? first.pos : start, last.end, msg, built.params,
          (key) => `${lead}{${call(key, built.params)}}${trail}`);
      }
      run = [];
    };
    for (const c of children) {
      if (ts.isJsxText(c)) run.push(c);
      else if (ts.isJsxExpression(c) && c.expression && isSimpleExpr(c.expression) && !isStringy(c.expression)) run.push(c);
      else {
        flush();
        if (ts.isJsxExpression(c) && c.expression) addValue(c, "expr", c.expression, (x) => x);
      }
    }
    flush();
  };

  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      visitChildren(node.children);
    } else if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(sf);
      const init = node.initializer;
      if (isTextKey(name, true) && init) {
        if (ts.isStringLiteral(init)) {
          add(node, `attr:${name}`, init.getStart(sf), init.end, init.text, [], (key) => `{${call(key, [])}}`);
        } else if (ts.isJsxExpression(init)) {
          addValue(node, `attr:${name}`, init.expression, (x) => x);
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (isTextKey(name, false)) {
        if (!enclosingFunction(node) && isStringy(node.initializer)) {
          // Module-level data: translate on access so it follows the locale.
          const parts = templateParts(node.initializer);
          if (parts.every((p) => typeof p === "string")) {
            add(node, `prop:${name}`, node.getStart(sf), node.end, parts.join(""), [],
              (key) => `get ${node.name.getText(sf)}() { return t("${key}"); }`);
          } else {
            add(node, `prop:${name}!manual`, node.getStart(sf), node.end, buildMessage(parts, sf).msg, [], null);
          }
        } else {
          addValue(node, `prop:${name}`, node.initializer, (x) => x);
        }
      }
    } else if (ts.isCallExpression(node) && TOAST_CALLS.test(node.expression.getText(sf))) {
      addValue(node, "toast", node.arguments[0], (x) => x);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TEXT_SETTER.test(node.expression.text)) {
      addValue(node, `call:${node.expression.text}`, node.arguments[0], (x) => x);
    } else if (ts.isReturnStatement(node) && node.expression) {
      addValue(node, "return", node.expression, (x) => x);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function suggestKey(msg) {
  const words = msg.replace(/\{\{\w+\}\}/g, " ").replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/).slice(0, 4);
  return words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join("") || "text";
}

// en.json helpers

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function setKey(obj, key, value) {
  const parts = key.split(".");
  let o = obj;
  for (const k of parts.slice(0, -1)) {
    if (typeof o[k] === "string") throw new Error(`key ${key}: ${k} is already a string`);
    o = o[k] ??= {};
  }
  const leaf = parts.at(-1);
  if (typeof o[leaf] === "object") throw new Error(`key ${key} is already a group`);
  if (o[leaf] !== undefined && o[leaf] !== value) throw new Error(`key ${key} exists with different text: "${o[leaf]}"`);
  o[leaf] = value;
}

function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

/**
 * The placeholders in s, each once, in order of name. A translation keeps
 * every placeholder of the English and adds none, but may use one twice
 * where its language names the thing again.
 */
export const placeholders = (s) => [...new Set([...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].sort().join(",");

/** Adds `t` (and `Trans` when used) to the file's "@/i18n" import. */
function addImport(text) {
  const want = ["t"];
  if (/<Trans\b/.test(text)) want.push("Trans");
  const existing = /import\s*\{([^}]*)\}\s*from\s*"@\/i18n";/.exec(text);
  if (existing) {
    const names = new Set(existing[1].split(",").map((s) => s.trim()).filter(Boolean));
    want.forEach((n) => names.add(n));
    return text.replace(existing[0], `import { ${[...names].sort().join(", ")} } from "@/i18n";`);
  }
  const imports = [...text.matchAll(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm)];
  const last = imports.at(-1);
  const line = `import { ${want.sort().join(", ")} } from "@/i18n";`;
  if (last) {
    const at = last.index + last[0].length;
    return `${text.slice(0, at)}\n${line}${text.slice(at)}`;
  }
  // No imports yet: go after the license header.
  const header = /^(?:\/\/.*\n)*/.exec(text)[0];
  return `${header}${header ? "\n" : ""}${line}\n\n${text.slice(header.length).replace(/^\n+/, "")}`;
}

/** Local bindings named `t` would shadow the import. */
function tBindings(sf) {
  const lines = [];
  const visit = (n) => {
    if ((ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isBindingElement(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === "t") {
      lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

function cmdScan(args) {
  const results = [];
  for (const file of walk(SRC)) {
    const rel = path.relative(ROOT, file);
    if (SKIP.some((re) => re.test(rel))) continue;
    const found = findings(parse(file));
    if (found.length) results.push({ file: rel, n: found.length });
  }
  results.sort((a, b) => b.n - a.n);
  const total = results.reduce((n, r) => n + r.n, 0);
  if (!args.includes("--total")) for (const r of results) console.log(`${String(r.n).padStart(5)}  ${r.file}`);
  console.log(`${total} strings in ${results.length} files`);
}

function cmdPlan(files) {
  for (const f of files) {
    const sf = parse(path.resolve(f));
    const shadow = tBindings(sf);
    if (shadow.length) console.log(`# rename local "t" bindings first: lines ${shadow.join(", ")}`);
    for (const r of findings(sf)) {
      console.log(`${r.id}\t${suggestKey(r.msg)}\t${r.msg}${r.kind === "jsx" ? "" : `\t[${r.kind}]`}`);
    }
  }
}

function cmdApply(file, mapFile, ns) {
  const abs = path.resolve(file);
  const sf = parse(abs);
  const shadow = tBindings(sf);
  if (shadow.length) throw new Error(`${file}: rename local "t" bindings first (lines ${shadow.join(", ")})`);
  const byId = new Map(findings(sf).map((r) => [r.id, r]));
  const en = readJson(EN);
  const edits = [];
  const errors = [];
  for (const raw of fs.readFileSync(mapFile, "utf8").split("\n")) {
    if (!raw.trim() || raw.startsWith("#")) continue;
    const [id, keyIn, englishIn] = raw.split("\t");
    const r = byId.get(id);
    if (!r) { errors.push(`${id}: no finding with this id`); continue; }
    if (keyIn === "!ignore") {
      edits.push({ start: r.ignoreAt.pos, end: r.ignoreAt.pos, text: r.ignoreAt.text });
      continue;
    }
    if (!r.replace) { errors.push(`${id}: needs a manual edit (${r.kind})`); continue; }
    const key = keyIn.startsWith("=") ? keyIn.slice(1) : keyIn.startsWith("common.") || !ns ? keyIn : `${ns}.${keyIn}`;
    const english = englishIn?.trim() ? englishIn.trim() : r.msg;
    if (placeholders(english) !== placeholders(r.msg)) {
      errors.push(`${id}: placeholders {${placeholders(english)}} must be {${placeholders(r.msg)}}`);
      continue;
    }
    try {
      setKey(en, key, english);
    } catch (e) {
      errors.push(`${id}: ${e.message}`);
      continue;
    }
    edits.push({ start: r.start, end: r.end, text: r.replace(key) });
  }
  if (errors.length) throw new Error(errors.join("\n"));
  edits.sort((a, b) => b.start - a.start);
  let text = sf.text;
  for (const e of edits) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  if (edits.length) text = addImport(text);
  fs.writeFileSync(abs, text);
  fs.writeFileSync(EN, `${JSON.stringify(en, null, 2)}\n`);
  console.log(`${file}: ${edits.length} strings moved to en.json`);
}

function cmdKeys() {
  const en = flatten(readJson(EN));
  const base = (k) => k.replace(/_(zero|one|two|few|many|other)$/, "");
  const known = new Set(Object.keys(en).flatMap((k) => [k, base(k)]));
  let problems = 0;
  for (const file of walk(SRC)) {
    const rel = path.relative(ROOT, file);
    if (/__tests__|\.test\./.test(rel)) continue;
    // Examples in comments aren't uses.
    const text = fs.readFileSync(file, "utf8").replace(/^\s*(\*|\/\/).*$/gm, "");
    for (const m of text.matchAll(/\bt\(\s*"([\w.-]+)"|<Trans\s+k="([\w.-]+)"/g)) {
      const key = m[1] ?? m[2];
      if (!known.has(key)) { console.log(`missing in en.json: ${key} (${rel})`); problems++; }
    }
  }
  for (const f of fs.readdirSync(LOCALES)) {
    if (f === "en.json") continue;
    const other = flatten(readJson(path.join(LOCALES, f)));
    // A plural form the language doesn't have (ja, ko and zh have no _one) isn't missing.
    const forms = new Intl.PluralRules(f.replace(/\.json$/, "")).resolvedOptions().pluralCategories;
    const unused = (k) => { const m = /_(zero|one|two|few|many)$/.exec(k); return m && !forms.includes(m[1]); };
    const missing = Object.keys(en).filter((k) => other[k] === undefined && !unused(k));
    const extra = Object.keys(other).filter((k) => en[k] === undefined && !known.has(base(k)));
    const badVars = Object.keys(en).filter((k) => other[k] !== undefined && placeholders(other[k]) !== placeholders(en[k]));
    if (missing.length || extra.length || badVars.length) {
      console.log(`${f}: ${missing.length} missing, ${extra.length} not in en.json, ${badVars.length} with different placeholders`);
      problems++;
    }
  }
  console.log(problems ? `${problems} problems` : "ok");
  process.exitCode = problems ? 1 : 0;
}

if (process.argv[1] && import.meta.filename === fs.realpathSync(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(2);
  const nsIdx = args.indexOf("--ns");
  const ns = nsIdx >= 0 ? args.splice(nsIdx, 2)[1] : "";
  try {
    if (cmd === "scan") cmdScan(args);
    else if (cmd === "plan") cmdPlan(args);
    else if (cmd === "apply") cmdApply(args[0], args[1], ns);
    else if (cmd === "keys") cmdKeys();
    else if (cmd === "imports") for (const f of args) fs.writeFileSync(f, addImport(fs.readFileSync(f, "utf8")));
    else console.log("usage: i18n.mjs scan|plan|apply|keys (see the header comment)");
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
