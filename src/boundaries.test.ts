import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Layering rules for the entry points that must run outside a browser and
 * stay movable into their own packages later:
 *
 * - `core/` (internal): imports only `core/` and its npm dependencies.
 * - `api/` (REST client) and `ws/` (websockets): import only `core/`, their
 *   own folder and `api/` (`ws/` may use its types).
 *
 * None of them may touch browser globals or keep module-level mutable state
 * (the auth/session code in `services/` keeps per-page caches that must not be
 * duplicated if `core/` is ever installed twice).
 *
 * This is a guard against accidents, not a sandbox: it reads the syntax tree
 * without a type checker, so it errs towards simple, predictable rules.
 */
const SRC = path.resolve(__dirname);

const RULES: Record<string, { layers: string[]; packages: string[] }> = {
  core: {
    layers: ["core"],
    packages: ["axios", "@apimatic/json-bigint", "@dfinity/identity"],
  },
  api: {
    layers: ["core", "api"],
    packages: ["axios"],
  },
  ws: {
    layers: ["core", "api", "ws"],
    packages: ["@apimatic/json-bigint"],
  },
};

/** Globals that exist in a browser but not in Node. */
const BROWSER_GLOBALS = new Set([
  "window",
  "self",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "history",
]);

/** Objects through which a browser global can be reached as a property. */
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);

const MUTABLE_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

const SOURCE_FILE = /\.(c|m)?[jt]sx?$/;
const NOT_SOURCE = /(\.(test|spec)\.(c|m)?[jt]sx?|\.d\.(c|m)?ts)$/;

function isSourceFile(name: string): boolean {
  return SOURCE_FILE.test(name) && !NOT_SOURCE.test(name);
}

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return isSourceFile(entry.name) ? [full] : [];
  });
}

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(c|m)?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(file: string, text = fs.readFileSync(file, "utf8")) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.ES2022,
    true,
    scriptKind(file)
  );
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

// ── Imports ─────────────────────────────────────────────────────────────────

/**
 * Every module a file depends on: `import`/`export … from`, dynamic
 * `import()`, `import("…")` in a type, `import x = require("…")` and
 * `require("…")`.
 */
function moduleSpecifiers(sf: ts.SourceFile): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specs.push(node.argument.literal.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specs.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

/** First folder under `src/` that a relative import lands in. */
function layerOf(file: string, spec: string): string {
  const target = path.resolve(path.dirname(file), spec);
  return path.relative(SRC, target).split(path.sep)[0];
}

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function forbiddenImports(
  sf: ts.SourceFile,
  rule: { layers: string[]; packages: string[] }
): string[] {
  return moduleSpecifiers(sf).filter((spec) =>
    spec.startsWith(".")
      ? !rule.layers.includes(layerOf(sf.fileName, spec))
      : !rule.packages.includes(packageName(spec))
  );
}

// ── Browser globals ─────────────────────────────────────────────────────────

/** Nodes that open a scope for the names declared directly in them. */
function isScope(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isFunctionLike(node) ||
    ts.isBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isClassLike(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node)
  );
}

function nearestScope(
  node: ts.Node,
  accept: (n: ts.Node) => boolean = isScope
): ts.Node {
  let current = node.parent;
  while (current && !accept(current)) current = current.parent;
  return current ?? node.getSourceFile();
}

const isVarScope = (n: ts.Node) =>
  ts.isSourceFile(n) || ts.isFunctionLike(n) || ts.isModuleBlock(n);

function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNames(element.name)
  );
}

/** Names declared in each scope of the file (parameters, variables, imports …). */
function declaredNames(sf: ts.SourceFile): Map<ts.Node, Set<string>> {
  const scopes = new Map<ts.Node, Set<string>>();
  const declare = (scope: ts.Node, ids: ts.Identifier[]) => {
    const set = scopes.get(scope) ?? new Set<string>();
    ids.forEach((id) => set.add(id.text));
    scopes.set(scope, set);
  };

  const visit = (node: ts.Node) => {
    if (ts.isParameter(node)) {
      declare(node.parent, bindingNames(node.name));
    } else if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      if (ts.isCatchClause(list)) {
        declare(list, bindingNames(node.name));
      } else if (ts.isVariableDeclarationList(list)) {
        const blockScoped =
          (list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0;
        declare(
          nearestScope(list, blockScoped ? isScope : isVarScope),
          bindingNames(node.name)
        );
      }
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node) ||
        ts.isImportEqualsDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      declare(nearestScope(node), [node.name]);
    } else if (
      (ts.isFunctionExpression(node) || ts.isClassExpression(node)) &&
      node.name
    ) {
      declare(node, [node.name]);
    } else if (ts.isImportClause(node) && node.name) {
      declare(sf, [node.name]);
    } else if (ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) {
      declare(sf, [node.name]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return scopes;
}

/**
 * An identifier that names something rather than reading a variable: a
 * declaration, a property or member name, an import/export specifier, a
 * label. Default values and initializers are not names, so they are checked.
 */
function isNameNotReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isParameter(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isModuleDeclaration(parent) ||
      ts.isImportEqualsDeclaration(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  if (ts.isQualifiedName(parent) && parent.right === node) return true;
  if (
    ts.isBindingElement(parent) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return true;
  }
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) {
    return true;
  }
  if (
    (ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) &&
    parent.label === node
  ) {
    return true;
  }
  return false;
}

function isDeclaredInScope(
  node: ts.Identifier,
  scopes: Map<ts.Node, Set<string>>
): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (scopes.get(current)?.has(node.text)) return true;
  }
  return false;
}

/** `globalThis.localStorage`, `self["document"]`, … */
function globalMemberName(node: ts.Node): string | null {
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    GLOBAL_OBJECTS.has(node.expression.text)
  ) {
    return node.name.text;
  }
  if (
    ts.isElementAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    GLOBAL_OBJECTS.has(node.expression.text) &&
    ts.isStringLiteralLike(node.argumentExpression)
  ) {
    return node.argumentExpression.text;
  }
  return null;
}

function browserGlobals(sf: ts.SourceFile): string[] {
  const scopes = declaredNames(sf);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const member = globalMemberName(node);
    if (member !== null && BROWSER_GLOBALS.has(member)) {
      const owner = (node as ts.PropertyAccessExpression).expression as ts.Identifier;
      if (!isDeclaredInScope(owner, scopes)) {
        // One finding per access: `window.location` is not also `window`.
        found.push(`${owner.text}.${member} (line ${lineOf(sf, node)})`);
        return;
      }
    } else if (
      ts.isIdentifier(node) &&
      BROWSER_GLOBALS.has(node.text) &&
      !isNameNotReference(node) &&
      !isDeclaredInScope(node, scopes)
    ) {
      found.push(`${node.text} (line ${lineOf(sf, node)})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// ── Module-level mutable state ──────────────────────────────────────────────

/** Strip `(x)`, `x as T`, `x satisfies T`, `<T>x` and `x!`, but not `as const`. */
function unwrap(expr: ts.Expression): ts.Expression {
  while (true) {
    if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) {
      expr = expr.expression;
    } else if (ts.isSatisfiesExpression(expr) || ts.isTypeAssertionExpression(expr)) {
      expr = expr.expression;
    } else if (ts.isAsExpression(expr)) {
      const isConst =
        ts.isTypeReferenceNode(expr.type) &&
        ts.isIdentifier(expr.type.typeName) &&
        expr.type.typeName.text === "const";
      if (isConst) return expr;
      expr = expr.expression;
    } else {
      return expr;
    }
  }
}

/** `new Map()`, `new globalThis.Set()`, … */
function mutableConstructor(expr: ts.Expression): string | null {
  if (!ts.isNewExpression(expr)) return null;
  const callee = expr.expression;
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        GLOBAL_OBJECTS.has(callee.expression.text)
      ? callee.name.text
      : null;
  return name !== null && MUTABLE_CONSTRUCTORS.has(name) ? `new ${name}` : null;
}

/**
 * A container that starts empty and is clearly meant to be filled at run
 * time: `{}`, `[]`, `new Map()` … Non-empty literals are constant tables
 * (env URLs, validators) and pass.
 */
function emptyContainer(init: ts.Expression): string | null {
  const expr = unwrap(init);
  const constructed = mutableConstructor(expr);
  if (constructed) return constructed;
  if (ts.isObjectLiteralExpression(expr) && expr.properties.length === 0) {
    return "{}";
  }
  if (ts.isArrayLiteralExpression(expr) && expr.elements.length === 0) {
    return "[]";
  }
  return null;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === kind)
  );
}

function moduleState(sf: ts.SourceFile): string[] {
  const found: string[] = [];

  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of list.declarations) {
      const name = decl.name.getText(sf);
      const line = lineOf(sf, decl);
      if (!isConst) {
        found.push(`top-level let/var ${name} (line ${line})`);
        continue;
      }
      const container = decl.initializer && emptyContainer(decl.initializer);
      if (container) {
        found.push(`top-level ${name} = ${container} (line ${line})`);
      }
    }
  }

  // Static class fields live as long as the module, wherever the class is.
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyDeclaration(node) &&
      hasModifier(node, ts.SyntaxKind.StaticKeyword) &&
      node.initializer
    ) {
      const readonly = hasModifier(node, ts.SyntaxKind.ReadonlyKeyword);
      const container = emptyContainer(node.initializer);
      if (!readonly || container) {
        found.push(
          `static ${node.name.getText(sf)} (line ${lineOf(sf, node)})`
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return found;
}

// ── Checks ──────────────────────────────────────────────────────────────────

describe("entry-point boundaries", () => {
  for (const [layer, rule] of Object.entries(RULES)) {
    const files = sourceFiles(path.join(SRC, layer));

    describe(`${layer}/`, () => {
      if (files.length === 0) {
        it.skip("has no source files yet", () => {});
        return;
      }

      it.each(files.map((f) => [path.relative(SRC, f), f]))(
        "%s imports only allowed layers and packages",
        (_name, file) => {
          expect(forbiddenImports(parse(file), rule)).toEqual([]);
        }
      );

      it.each(files.map((f) => [path.relative(SRC, f), f]))(
        "%s uses no browser globals",
        (_name, file) => {
          expect(browserGlobals(parse(file))).toEqual([]);
        }
      );

      it.each(files.map((f) => [path.relative(SRC, f), f]))(
        "%s keeps no module-level mutable state",
        (_name, file) => {
          expect(moduleState(parse(file))).toEqual([]);
        }
      );
    });
  }

  describe("the checker itself", () => {
    const fixture = (text: string, name = "fixture.ts") =>
      parse(path.join(SRC, "core", name), text);

    it("selects every JS/TS source file, not tests or declarations", () => {
      for (const name of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.jsx", "a.mjs", "a.cjs"]) {
        expect(isSourceFile(name)).toBe(true);
      }
      for (const name of ["a.test.ts", "a.spec.tsx", "a.test.mjs", "a.d.ts", "a.d.mts", "a.json", "a.md"]) {
        expect(isSourceFile(name)).toBe(false);
      }
    });

    it("collects every import form", () => {
      const sf = fixture(
        [
          'import { a } from "../services/a";',
          'export { b } from "../services/b";',
          'const c = import("../services/c");',
          'type D = import("../services/d").D;',
          'import e = require("../services/e");',
          'const f = require("../services/f");',
          'import g from "react";',
          'import { h } from "./h";',
        ].join("\n")
      );
      expect(forbiddenImports(sf, RULES.core)).toEqual([
        "../services/a",
        "../services/b",
        "../services/c",
        "../services/d",
        "../services/e",
        "../services/f",
        "react",
      ]);
    });

    it("flags browser globals, also through globalThis/self and defaults", () => {
      const sf = fixture(
        [
          "export const a = () => localStorage.getItem('x');",
          "export const b = () => globalThis.sessionStorage;",
          "export const c = () => globalThis['document'];",
          "export const d = () => self;",
          "export function e({ storage = localStorage } = {}) { return storage; }",
          "export const f = () => window.location.href;",
        ].join("\n")
      );
      expect(browserGlobals(sf)).toEqual([
        "localStorage (line 1)",
        "globalThis.sessionStorage (line 2)",
        "globalThis.document (line 3)",
        "self (line 4)",
        "localStorage (line 5)",
        "window.location (line 6)",
      ]);
    });

    it("allows local names that shadow a global, and Node-safe globalThis use", () => {
      const sf = fixture(
        [
          'import { location } from "./places";',
          "export function latest(history: string[]) { return history[0] + location; }",
          "export function pick({ navigator }: { navigator: string }) { return navigator; }",
          "export function load() { const document = { id: 1 }; return document.id; }",
          "export const ws = () => globalThis.WebSocket;",
          "export const obj = { window: 1, history: 2 };",
          "export class Box { document = 1; read() { return this.document; } }",
        ].join("\n")
      );
      expect(browserGlobals(sf)).toEqual([]);
    });

    it("still flags a global used outside the scope that shadows it", () => {
      const sf = fixture(
        [
          "export function a(history: string[]) { return history; }",
          "export const b = () => history.length;",
        ].join("\n")
      );
      expect(browserGlobals(sf)).toEqual(["history (line 2)"]);
    });

    it("flags module-level mutable state", () => {
      const sf = fixture(
        [
          "let counter = 0;",
          "const cache: Record<string, number> = {};",
          "const seen: string[] = [];",
          "const byId = new Map<string, number>();",
          "const ids = new globalThis.Set();",
          "const typed = [] as string[];",
          "export class Store { static cache = new Map(); static count = 0; }",
          "export class Frozen { static readonly bag = {}; }",
        ].join("\n")
      );
      expect(moduleState(sf)).toEqual([
        "top-level let/var counter (line 1)",
        "top-level cache = {} (line 2)",
        "top-level seen = [] (line 3)",
        "top-level byId = new Map (line 4)",
        "top-level ids = new Set (line 5)",
        "top-level typed = [] (line 6)",
        "static cache (line 7)",
        "static count (line 7)",
        "static bag (line 8)",
      ]);
    });

    it("allows constant tables and readonly statics", () => {
      const sf = fixture(
        [
          'export const URLS: Record<string, string> = { prod: "https://odin.fun" };',
          'const STATUSES = ["a", "b"] as const;',
          "const EMPTY = [] as const;",
          "export const VALIDATORS = { name: (v: string) => v };",
          "export class Limits { static readonly MAX = 32; }",
          "export function f() { const local: string[] = []; return local; }",
        ].join("\n")
      );
      expect(moduleState(sf)).toEqual([]);
    });
  });
});
