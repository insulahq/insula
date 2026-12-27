#!/usr/bin/env node
/**
 * Grey text in the panels must be readable: 4.5:1 against its background, in
 * both themes. This finds the greys that are not, and `--fix` replaces them.
 *
 *   light: gray-300 (1.5:1) and gray-400 (2.6:1) on white  → gray-500 (4.8:1)
 *          gray-500 (4.4:1) on a gray-100/200 surface      → gray-600 (6.9:1)
 *   dark:  gray-500 (3.0:1) and gray-600 on gray-800       → gray-400 (5.6:1)
 *          gray-400 (4.0:1) on a gray-600/700 surface      → gray-300
 *   A light grey with no `dark:` partner gets one.
 *
 * Read from the syntax tree, one class list at a time. Left alone: icons
 * (`<Icon size=… />`, decoration), and everything inside a surface that is dark
 * in both themes (terminals, log views), where a light grey is right. Where the
 * surface is out of sight, a line says so itself with a comment: `on-dark`.
 *
 *   node scripts/audit-muted-text.cjs [--check | --fix]
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [ROOT, path.join(ROOT, 'backend')] }));
const DIRS = ['frontend/admin-panel/src', 'frontend/tenant-panel/src', 'packages/ui-shared/src', 'packages/ui-restore-cart/src'];

const DARK_SURFACE = /(?:^|\s)bg-(?:(?:gray|slate|zinc|neutral|stone)-(?:700|800|900|950)|black)(?=\s|$)/;
const has = (list, re) => list.some((c) => re.test(c));

/** The class list with readable greys, name by name; an added partner rides along in the entry of its light grey. */
function readable(classes) {
  let out = [...classes];
  const swap = (re, to) => { out = out.map((c) => c.replace(re, to)); };

  for (const [light, dark] of [['text-gray-', 'dark:text-gray-'], ['placeholder:text-gray-', 'dark:placeholder:text-gray-'], ['placeholder-gray-', 'dark:placeholder-gray-']]) {
    const faint = has(out, new RegExp(`^${light}[34]00$`));
    const muted = faint || out.includes(`${light}500`);
    swap(new RegExp(`^${light}[34]00$`), `${light}500`);
    if (light === 'text-gray-') {
      if (has(out, /^bg-gray-[12]00$/)) swap(/^text-gray-500$/, 'text-gray-600');
    }
    swap(new RegExp(`^${dark}[567]00$`), `${dark}400`);
    const partner = light === 'text-gray-' ? /^dark:text-/ : /^dark:placeholder/;
    if (muted && !has(out, partner)) {
      swap(new RegExp(`^${light}[56]00$`), `$& ${dark}400`);
    }
    if (light === 'text-gray-' && has(out, /^dark:bg-gray-[67]00$/)) swap(/dark:text-gray-400$/, 'dark:text-gray-300');
    // A hover colour equal to the resting one shows nothing.
    if (light === 'text-gray-' && has(out, /^text-gray-500(?: |$)/)) swap(/^hover:text-gray-500$/, 'hover:text-gray-700');
    if (light === 'text-gray-' && has(out, /dark:text-gray-400$/)) swap(/^dark:hover:text-gray-400$/, 'dark:hover:text-gray-200');
  }
  return out;
}

/** Components of ours that are dark in both themes: their children sit on it. */
const DARK_COMPONENTS = new Set(['BulkActionBar']);

const attribute = (el, name) => el.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);

/** Whether the class list belongs to an icon, or sits on a surface dark in both themes. */
function exempt(node) {
  for (let n = node.parent, own = true; n; n = n.parent) {
    const el = ts.isJsxElement(n) ? n.openingElement : ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n) ? n : null;
    if (!el) continue;
    if (own && ts.isJsxSelfClosingElement(el) && (attribute(el, 'size') || el.tagName.getText() === 'svg')) return true;
    own = false;
    if (DARK_COMPONENTS.has(el.tagName.getText())) return true;
    const cls = attribute(el, 'className');
    if (cls && DARK_SURFACE.test(cls.getText().replace(/["'`{}]/g, ' '))) return true;
  }
  return false;
}

/** Every string piece of a file that holds class names, with its replacement. */
function findings(file, text) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const lines = text.split('\n');
  const saysOnDark = (at) => /(?:\/\/|\/\*).*\bon-dark\b/.test(lines[src.getLineAndCharacterOfPosition(at).line]);
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      const start = node.getStart(src);
      const raw = text.slice(start, node.end);
      if (/text-gray-\d|placeholder-gray-\d/.test(raw) && !DARK_SURFACE.test(raw.replace(/["'`{}$]/g, ' ')) && !saysOnDark(start) && !exempt(node)) {
        const body = raw.replace(/^["'`}]|(?:["'`]|\$\{)$/g, '');
        const offset = raw.indexOf(body);
        // Name by name, so the source keeps its own spacing.
        const fixed = readable(body.split(/\s+/).filter(Boolean));
        let i = 0;
        const to = body.replace(/\S+/g, () => fixed[i++]);
        if (to !== body) {
          found.push({ start: start + offset, end: start + offset + body.length, from: body, to,
            line: src.getLineAndCharacterOfPosition(start).line + 1 });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return found;
}

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : files(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

const fix = process.argv.includes('--fix');
let total = 0;
for (const file of DIRS.flatMap((d) => files(path.join(ROOT, d)))) {
  let text = fs.readFileSync(file, 'utf8');
  const found = findings(file, text);
  total += found.length;
  if (fix) {
    for (const f of [...found].reverse()) text = text.slice(0, f.start) + f.to + text.slice(f.end);
    if (found.length) fs.writeFileSync(file, text);
  } else {
    for (const f of found) console.log(`${path.relative(ROOT, file)}:${f.line}\n  - ${f.from.trim()}\n  + ${f.to.trim()}`);
  }
}
if (fix) console.log(`audit-muted-text: ${total} class list(s) changed.`);
else if (total) { console.log(`\naudit-muted-text: ${total} class list(s) with grey text below 4.5:1. Fix: node scripts/audit-muted-text.cjs --fix`); process.exit(1); }
else console.log('audit-muted-text: every grey text is readable in both themes.');
