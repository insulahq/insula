#!/usr/bin/env node
/**
 * Compares what the backend's handlers return with what the panels say they
 * get, using the type checker only: no database, no running server.
 *
 * For every `apiFetch<T>(url)` in a panel it finds the route, takes the type
 * its handler returns, turns that into what JSON makes of it (a Date is a
 * string), and asks the compiler whether it fits T.
 *
 *   node scripts/audit-response-drift.cjs [--json]
 *   node scripts/audit-response-drift.cjs --check             CI: fail on a new mismatch,
 *                                                             or a response type a panel declares itself
 *   node scripts/audit-response-drift.cjs --update-baseline   after fixing one
 *
 * Response types belong in packages/api-contracts, where both sides read them.
 * An alias of a contract type is fine, and so is a small shape written straight
 * into `apiFetch<{ ... }>`. The check reads the argument of `apiFetch<...>` only:
 * not a cast of the result, nor what a caller passes to a hook's own `<T>`.
 *
 * Needs the built packages/api-contracts and packages/ui-restore-cart.
 *
 * What it cannot see, and counts instead: a URL built in a way it cannot
 * follow, a route without a readable handler, an answer of type `any`. Not
 * counted: `any` deeper inside an answer, which fits everything, and keys a
 * Fastify `response` schema strips. A field the backend sends and the
 * panel does not declare is not reported either: it harms nobody.
 */
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const F = ts.TypeFlags;
const isTest = (file) => /__tests__|\.test\./.test(file);

function parseConfig(file, overrides = {}) {
  return ts.getParsedCommandLineOfConfigFile(file, { noEmit: true, ...overrides }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')); },
  });
}

/** Source text of the type `type` has after a trip through JSON. */
function wireType(checker, type, depth = 0, stack = []) {
  const to = (t, d = depth, s = stack) => wireType(checker, t, d, s);
  if (type.flags & (F.Any | F.Unknown | F.BigIntLike)) return 'any';
  if (type.flags & (F.StringLiteral | F.NumberLiteral)) return JSON.stringify(type.value);
  if (type.flags & F.BooleanLiteral) return checker.typeToString(type);
  if (type.flags & (F.Undefined | F.Void)) return 'undefined';
  if (type.flags & F.Null) return 'null';
  if (type.flags & F.Never) return 'never';
  if (type.isUnion()) return `(${[...new Set(type.types.map((t) => to(t)))].join('|')})`;
  if (type.flags & F.StringLike) return 'string';
  if (type.flags & F.NumberLike) return 'number';
  if (type.flags & F.BooleanLike) return 'boolean';
  if (type.flags & F.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? to(constraint) : 'any';
  }
  const name = type.symbol?.name;
  if (name === 'Date') return 'string';
  if (name === 'Map' || name === 'Set') return '{}';
  if (name === 'Buffer' || name === 'Promise' || depth > 9 || stack.includes(type)) return 'any';
  const inner = (t) => to(t, depth + 1, [...stack, type]);
  if (checker.isTupleType(type)) return `[${checker.getTypeArguments(type).map(inner).join(',')}]`;
  if (checker.isArrayType(type)) return `(${inner(checker.getTypeArguments(type)[0])})[]`;
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) return 'undefined';
  const members = checker.getPropertiesOfType(type).map((prop) => {
    const propType = checker.getTypeOfSymbol(prop);
    const optional = prop.flags & ts.SymbolFlags.Optional
      || (propType.isUnion() && propType.types.some((t) => t.flags & F.Undefined));
    return `${JSON.stringify(prop.name)}${optional ? '?' : ''}:${inner(propType)}`;
  });
  const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
  if (index) members.push(`[key:string]:${inner(index.type)}`);
  return `{${members.join(';')}}`;
}

/** Types of everything a handler returns or sends with a success status. */
function answersOf(checker, handler) {
  const found = new Set();
  const add = (type) => {
    const settled = checker.getAwaitedType(type) ?? type;
    if (settled.flags & (F.Void | F.Undefined | F.Never)) return;
    if (/FastifyReply/.test(checker.typeToString(settled))) return;
    found.add(wireType(checker, settled));
  };
  const visit = (node) => {
    if (node !== handler && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) add(checker.getTypeAtLocation(node.expression));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'send') {
      const target = node.expression.expression.getText();
      if (/^\(?(await )?(reply|res)\b/.test(target) && !/(status|code)\([45]/.test(target) && node.arguments[0]) {
        add(checker.getTypeAtLocation(node.arguments[0]));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(handler);
  if (ts.isArrowFunction(handler) && !ts.isBlock(handler.body)) add(checker.getTypeAtLocation(handler.body));
  return [...found];
}

function backendRoutes() {
  const root = path.join(ROOT, 'backend');
  const config = parseConfig(path.join(root, 'tsconfig.json'));
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const app = fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8');
  const prefixes = new Set(['', ...[...app.matchAll(/prefix:\s*'([^']+)'/g)].map((m) => m[1])]);
  const routes = [];
  let unread = 0;
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(`${root}/src/`) || isTest(source.fileName)) continue;
    const visit = (node) => {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const verb = node.expression.name.text;
      const [url] = node.arguments;
      const last = node.arguments[node.arguments.length - 1];
      const handler = last && ts.isIdentifier(last) ? initializerOf(last) : last;
      if (!handler) return;
      if (!/^(get|post|put|patch|delete)$/.test(verb) || !url || !ts.isStringLiteralLike(url) || !url.text.startsWith('/')) return;
      if (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) return;
      const answers = answersOf(checker, handler);
      if (answers.length === 0) { unread += 1; return; }
      for (const prefix of prefixes) {
        const full = prefix + url.text;
        if (!full.startsWith('/api/')) continue;
        const pattern = full.split('/').map((s) => (s.startsWith(':') ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
        routes.push({ method: verb.toUpperCase(), url: full, params: full.split(':').length, match: new RegExp(`^${pattern}$`), answer: answers.join('|') });
      }
    };
    visit(source);
  }
  // A fixed path wins over one with a parameter, as in Fastify's router.
  return { routes: routes.sort((a, b) => a.params - b.params), unread };
}

/** The URL an expression builds, `X` for each inserted value; null when unclear. */
function urlOf(node) {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return urlOf(node.expression);
  if (ts.isConditionalExpression(node)) return urlOf(node.whenTrue) ?? urlOf(node.whenFalse);
  if (ts.isIdentifier(node)) return urlOf(initializerOf(node));
  if (ts.isBinaryExpression(node)) {
    const left = urlOf(node.left);
    return left === null ? null : left + (urlOf(node.right) ?? '?');
  }
  if (!ts.isTemplateExpression(node)) return null;
  let url = node.head.text;
  for (const { expression, literal } of node.templateSpans) {
    if (url === '') {
      const base = urlOf(expression);
      if (base === null) return null;
      url = base;
    } else url += url.endsWith('/') ? 'X' : '?'; // after a segment: a query string
    url += literal.text;
  }
  return url;
}

function initializerOf(identifier) {
  let scope = identifier.parent;
  while (scope) {
    if (ts.isFunctionLike(scope) || ts.isSourceFile(scope)) {
      let found = null;
      const visit = (node) => {
        if (ts.isVariableDeclaration(node) && node.name.getText() === identifier.text && node.initializer && node.pos < identifier.pos) found ??= node.initializer;
        ts.forEachChild(node, visit);
      };
      visit(scope);
      if (found) return found;
    }
    scope = scope.parent;
  }
  return null;
}

function methodOf(options) {
  if (!options) return 'GET';
  if (!ts.isObjectLiteralExpression(options)) return null;
  const property = options.properties.find((p) => p.name?.getText() === 'method');
  return property ? urlOf(property.initializer) : 'GET';
}

/**
 * Every place where `sent` does not fit `wanted`, field by field. The compiler's
 * own message stops at the first one, so a known mismatch would hide a new one
 * beside it; and it prints unions in an order that unrelated files change.
 */
function mismatchesOf(checker, sent, wanted, where = '', depth = 0) {
  if (depth > 12 || checker.isTypeAssignableTo(sent, wanted)) return [];
  const members = (type) => (type.isUnion() ? type.types : [type]);
  const found = [];
  const report = (why) => found.push({ where, why });
  let rest = members(sent);
  for (const [flag, why] of [[F.Undefined, 'can be absent'], [F.Null, 'can be null']]) {
    const empty = rest.filter((t) => t.flags & flag);
    if (empty.some((t) => !checker.isTypeAssignableTo(t, wanted))) report(why);
    rest = rest.filter((t) => !(t.flags & flag));
  }
  const targets = members(wanted).filter((t) => !(t.flags & (F.Undefined | F.Null)));
  const values = [];
  for (const type of rest) {
    if (checker.isTypeAssignableTo(type, wanted)) continue;
    const isObject = type.flags & F.Object;
    const [target] = targets;
    if (!isObject || targets.length !== 1 || !(target.flags & (F.Object | F.Intersection))) {
      values.push(isObject ? 'an object' : checker.typeToString(type));
    } else if (checker.isArrayType(type) || checker.isArrayType(target)) {
      if (!checker.isArrayType(type) || !checker.isArrayType(target)) values.push('a list or its opposite');
      else {
        found.push(...mismatchesOf(checker, checker.getTypeArguments(type)[0], checker.getTypeArguments(target)[0], `${where}[]`, depth + 1));
      }
    } else {
      // `Record<string, any>`: the backend says nothing about its fields.
      if (checker.getIndexInfoOfType(type, ts.IndexKind.String)?.type.flags & F.Any) continue;
      const before = found.length;
      for (const property of checker.getPropertiesOfType(target)) {
        const at = where ? `${where}.${property.name}` : property.name;
        const own = checker.getPropertyOfType(type, property.name);
        if (own) found.push(...mismatchesOf(checker, checker.getTypeOfSymbol(own), checker.getTypeOfSymbol(property), at, depth + 1));
        else if (!(property.flags & ts.SymbolFlags.Optional)) found.push({ where: at, why: 'is never sent' });
      }
      if (found.length === before) values.push('an object');
    }
  }
  if (values.length > 0) report(`can be ${[...new Set(values)].sort().join(', ')}`);
  return found;
}

/** Named types with fields of their own that a panel declares for an answer. */
function panelOwnedTypes(program, checker) {
  const found = new Map();
  const isPanelCode = (file) => /^(frontend|packages\/ui-)/.test(path.relative(ROOT, file)) && !file.includes('/node_modules/') && !isTest(file);
  const isNull = (node) => ts.isLiteralTypeNode(node) && node.literal.kind === ts.SyntaxKind.NullKeyword;
  const hasOwnShape = (node) => ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node) || ts.isTypeLiteralNode(node)
    || ts.isMappedTypeNode(node) || ts.isTypeQueryNode(node) || (ts.isLiteralTypeNode(node) && !isNull(node))
    || [ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword].includes(node.kind)
    || ts.forEachChild(node, hasOwnShape) === true;
  const follow = (node, at) => {
    if (ts.isTypeReferenceNode(node)) {
      let symbol = checker.getSymbolAtLocation(node.typeName);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.declarations?.find((d) => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isEnumDeclaration(d));
      if (declaration && isPanelCode(declaration.getSourceFile().fileName)) {
        const key = `${path.relative(ROOT, declaration.getSourceFile().fileName)}: ${declaration.name.text}`;
        if (!found.has(key)) {
          found.set(key, { at, own: hasOwnShape(declaration) });
          ts.forEachChild(declaration, (child) => follow(child, at));
        }
      }
    }
    ts.forEachChild(node, (child) => follow(child, at));
  };
  for (const source of program.getSourceFiles()) {
    if (!isPanelCode(source.fileName)) continue;
    const visit = (node) => {
      ts.forEachChild(node, visit);
      if (ts.isCallExpression(node) && node.expression.getText() === 'apiFetch' && node.typeArguments) {
        follow(node.typeArguments[0], path.relative(ROOT, source.fileName));
      }
    };
    visit(source);
  }
  return [...found].filter(([, { own }]) => own).map(([type, { at }]) => ({ type, at }));
}

function auditPanel(panel, routes) {
  const root = path.join(ROOT, 'frontend', panel);
  const appConfig = path.join(root, 'tsconfig.app.json');
  const config = parseConfig(fs.existsSync(appConfig) ? appConfig : path.join(root, 'tsconfig.json'), { composite: false, incremental: false });
  const files = config.fileNames.filter((file) => !isTest(file));
  const checks = [];
  const texts = new Map();
  const count = { calls: 0, untyped: 0, urlUnclear: 0, noRoute: 0, anyAnswer: 0, compared: 0 };
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('apiFetch<')) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    let appended = '';
    const visit = (node) => {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) || node.expression.getText() !== 'apiFetch' || !node.typeArguments) return;
      count.calls += 1;
      const declared = node.typeArguments[0].getText();
      if (/^(void|unknown)$/.test(declared)) { count.untyped += 1; return; }
      const url = urlOf(node.arguments[0]);
      const method = methodOf(node.arguments[1]);
      if (url === null || method === null) { count.urlUnclear += 1; return; }
      const plain = url.split('?')[0].replace(/\/$/, '');
      const route = routes.find((r) => r.method === method && r.match.test(plain));
      if (!route) { count.noRoute += 1; return; }
      if (/^any$|^\{"data":any\b/.test(route.answer)) { count.anyAnswer += 1; return; }
      count.compared += 1;
      const n = checks.length;
      appended += `\ndeclare const __sent${n}: ${route.answer};\ndeclare const __read${n}: ${declared};`;
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      checks.push({ at: `${path.relative(ROOT, file)}:${line}`, route: `${method} ${route.url}` });
    };
    visit(source);
    if (appended) texts.set(file, text + appended);
  }
  const host = ts.createCompilerHost(config.options, true);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (file) => texts.get(file) ?? readFile(file);
  host.getSourceFile = (file, options, ...rest) => (texts.has(file)
    ? ts.createSourceFile(file, texts.get(file), options, true) : getSourceFile(file, options, ...rest));
  const program = ts.createProgram(files, config.options, host);
  const checker = program.getTypeChecker();
  const mismatches = [];
  for (const file of texts.keys()) {
    const types = new Map();
    for (const statement of program.getSourceFile(file).statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const [declaration] = statement.declarationList.declarations;
      const marker = declaration.name.getText().match(/^__(sent|read)(\d+)$/);
      if (marker) types.set(marker[1] + marker[2], checker.getTypeAtLocation(declaration.name));
    }
    for (const [name, sent] of types) {
      if (!name.startsWith('sent')) continue;
      const n = Number(name.slice(4));
      const wanted = types.get(`read${n}`);
      // A type parameter of the enclosing hook means nothing out here.
      if (wanted.flags & F.Any) { count.compared -= 1; count.untyped += 1; continue; }
      for (const mismatch of mismatchesOf(checker, sent, wanted)) mismatches.push({ ...checks[n], ...mismatch });
    }
  }
  return { count, mismatches, owned: panelOwnedTypes(program, checker) };
}

const { routes, unread } = backendRoutes();
const panels = ['admin-panel', 'tenant-panel'].map((panel) => ({ panel, ...auditPanel(panel, routes) }));
const BASELINE = path.join(__dirname, '.response-drift-baseline.txt');
/** No line numbers: they change with unrelated edits. */
const keyOf = (panel, { route, where, why }) => `${panel} | ${route} | ${where || 'the answer'} | ${why}`;
const keys = [...new Set(panels.flatMap(({ panel, mismatches }) => mismatches.map((m) => keyOf(panel, m))))].sort();

if (process.argv.includes('--update-baseline')) {
  fs.writeFileSync(BASELINE, `${keys.join('\n')}\n`);
  console.log(`baseline updated: ${keys.length} known mismatch(es)`);
} else if (process.argv.includes('--check')) {
  // A blind audit would find nothing and pass.
  const compared = panels.reduce((sum, p) => sum + p.count.compared, 0);
  const calls = panels.reduce((sum, p) => sum + p.count.calls, 0);
  const known = new Set(fs.readFileSync(BASELINE, 'utf8').split('\n').filter(Boolean));
  const added = keys.filter((k) => !known.has(k));
  const fixed = [...known].filter((k) => !keys.includes(k));
  if (compared < calls / 2) {
    console.error(`FAIL: only ${compared} of ${calls} panel calls could be compared; the audit no longer sees the code.`);
    process.exitCode = 1;
  }
  const owned = new Map(panels.flatMap((p) => p.owned.map(({ type, at }) => [type, at])));
  if (owned.size > 0) {
    console.error('FAIL: a panel declares the type of an answer itself. Move it to packages/api-contracts and import it:');
    for (const [type, at] of owned) console.error(`  ${type} (read in ${at})`);
    process.exitCode = 1;
  }
  if (added.length > 0) {
    console.error('FAIL: a panel expects something its route does not return. Correct the type (or the route):');
    for (const key of added) console.error(`  ${key}`);
    process.exitCode = 1;
  }
  if (fixed.length > 0) {
    console.error('FAIL: no longer mismatching. Run with --update-baseline so they stay fixed:');
    for (const key of fixed) console.error(`  ${key}`);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log(`response drift: OK — ${compared} of ${calls} calls compared, ${known.size} known mismatch(es), none new.`);
} else if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ routesWithoutReadableAnswer: unread, panels }, null, 2));
} else {
  for (const { panel, count, mismatches, owned } of panels) {
    console.log(`\n── ${panel}: ${count.compared} of ${count.calls} calls compared, ${mismatches.length} do not fit`);
    console.log(`   not compared: ${count.untyped} void/unknown, ${count.urlUnclear} with an unclear URL, ${count.noRoute} without a readable route, ${count.anyAnswer} answering "any"`);
    for (const { type, at } of owned) console.log(`declared in the panel: ${type} (read in ${at})`);
    for (const m of mismatches) console.log(`${m.route}\n   ${m.at}\n   ${m.where || 'the answer'} ${m.why}`);
  }
}
