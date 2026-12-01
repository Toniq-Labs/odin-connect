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

const BROWSER_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "history",
]);

const MUTABLE_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [full]
      : [];
  });
}

function parse(file: string) {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.ES2022,
    true
  );
}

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
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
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

function browserGlobals(sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && BROWSER_GLOBALS.has(node.text)) {
      const parent = node.parent;
      const isMemberName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isPropertyDeclaration(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node) ||
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        ts.isBindingElement(parent);
      if (!isMemberName) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${node.text} (line ${line + 1})`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function moduleState(sf: ts.SourceFile): string[] {
  const found: string[] = [];
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of list.declarations) {
      const name = decl.name.getText(sf);
      const { line } = sf.getLineAndCharacterOfPosition(decl.getStart());
      if (!isConst) {
        found.push(`top-level let/var ${name} (line ${line + 1})`);
      } else if (
        decl.initializer &&
        ts.isNewExpression(decl.initializer) &&
        ts.isIdentifier(decl.initializer.expression) &&
        MUTABLE_CONSTRUCTORS.has(decl.initializer.expression.text)
      ) {
        found.push(`top-level ${name} = new ${decl.initializer.expression.text} (line ${line + 1})`);
      }
    }
  }
  return found;
}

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
          const bad = moduleSpecifiers(parse(file)).filter((spec) =>
            spec.startsWith(".")
              ? !rule.layers.includes(layerOf(file, spec))
              : !rule.packages.includes(packageName(spec))
          );
          expect(bad).toEqual([]);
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

  it("flags a forbidden import, browser global and module state", () => {
    const sf = ts.createSourceFile(
      path.join(SRC, "core", "fixture.ts"),
      [
        'import { Connect } from "../services/connect";',
        'import React from "react";',
        "let cache = 1;",
        "const seen = new Map();",
        "export const read = () => localStorage.getItem('x');",
      ].join("\n"),
      ts.ScriptTarget.ES2022,
      true
    );
    const file = sf.fileName;
    const rule = RULES.core;
    const badImports = moduleSpecifiers(sf).filter((spec) =>
      spec.startsWith(".")
        ? !rule.layers.includes(layerOf(file, spec))
        : !rule.packages.includes(packageName(spec))
    );
    expect(badImports).toEqual(["../services/connect", "react"]);
    expect(browserGlobals(sf)).toEqual(["localStorage (line 5)"]);
    expect(moduleState(sf)).toHaveLength(2);
  });
});
