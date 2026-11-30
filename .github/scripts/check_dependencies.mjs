import { readdir, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ALLOWED_INTERNAL_DEPS = new Map([
  ["@csu/core", new Set()],
  ["@csu/relay", new Set()],
  ["@csu/storage-indexeddb", new Set(["@csu/core"])],
  ["@csu/storage-opfs", new Set(["@csu/core"])],
  ["@csu/transport-http", new Set(["@csu/core"])],
  [
    "@csu/demo",
    new Set([
      "@csu/core",
      "@csu/storage-indexeddb",
      "@csu/transport-http",
      "@csu/relay",
    ]),
  ],
]);

const FORBIDDEN_NODE_BUILTINS = new Set([
  "@csu/core",
  "@csu/storage-indexeddb",
  "@csu/storage-opfs",
  "@csu/transport-http",
]);

const NODE_BUILTIN_MODULES = new Set(
  builtinModules.map((mod) => (mod.startsWith("node:") ? mod.slice(5) : mod)),
);

function normalizePackageSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const [head] = specifier.split("/");
  return head ?? specifier;
}

function extractSpecifiers(fileName, sourceText) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    false,
    fileName.endsWith(".mts") ? ts.ScriptKind.TS : undefined,
  );
  const specs = [];

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specs.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specs;
}

async function listTsFiles(dirPath) {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".mts"))
    ) {
      files.push(full);
    }
  }
  return files;
}

function findCycle(graph) {
  const visiting = new Set();
  const visited = new Set();
  function dfs(node, stack) {
    if (visiting.has(node)) {
      return [...stack.slice(stack.indexOf(node)), node];
    }
    if (visited.has(node)) return null;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) {
      const cycle = dfs(next, [...stack, node]);
      if (cycle) return cycle;
    }
    visiting.delete(node);
    visited.add(node);
    return null;
  }
  for (const node of graph.keys()) {
    const cycle = dfs(node, []);
    if (cycle) return cycle;
  }
  return null;
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "../..");
  const packagesRoot = path.join(repoRoot, "packages");
  const pkgDirs = (await readdir(packagesRoot, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const errors = [];
  const graph = new Map();

  for (const dirName of pkgDirs) {
    const pkgDir = path.join(packagesRoot, dirName);
    const pkgJsonPath = path.join(pkgDir, "package.json");
    const pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8"));
    const pkgName = pkgJson.name;
    const allowedDeps = ALLOWED_INTERNAL_DEPS.get(pkgName);
    if (!allowedDeps) {
      errors.push(
        `[${dirName}] 未定義のパッケージです (${pkgName}): OP-12 ルール表に未登録`,
      );
      continue;
    }

    const declaredDeps = new Set();
    const edges = new Set();
    graph.set(pkgName, edges);

    for (const section of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const deps = pkgJson[section] ?? {};
      for (const depName of Object.keys(deps)) {
        declaredDeps.add(depName);
        if (!allowedDeps.has(depName)) {
          errors.push(
            `[${pkgName}] package.json (${section}) に許可されていない依存があります: ${depName}`,
          );
        } else {
          edges.add(depName);
        }
      }
    }

    const srcDir = path.join(pkgDir, "src");
    const tsFiles = await listTsFiles(srcDir);
    for (const filePath of tsFiles) {
      const raw = await readFile(filePath, "utf8");
      const relFile = path.relative(repoRoot, filePath);
      const specifiers = extractSpecifiers(relFile, raw);

      for (const spec of specifiers) {
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const resolved = path.resolve(path.dirname(filePath), spec);
          const relToSrc = path.relative(srcDir, resolved);
          if (relToSrc.startsWith("..") || path.isAbsolute(relToSrc)) {
            errors.push(
              `[${pkgName}] ${relFile}: パッケージ境界を越える相対 import は禁止です (${spec})`,
            );
          }
          continue;
        }

        const basePkg = normalizePackageSpecifier(spec);
        if (spec.startsWith("node:") || NODE_BUILTIN_MODULES.has(basePkg)) {
          if (FORBIDDEN_NODE_BUILTINS.has(pkgName)) {
            errors.push(
              `[${pkgName}] ${relFile}: Node 組み込みモジュールへの依存は禁止です (${spec})`,
            );
          }
          continue;
        }

        if (!allowedDeps.has(basePkg)) {
          errors.push(
            `[${pkgName}] ${relFile}: 許可されていない外部/ワークスペース import です (${spec})`,
          );
        } else {
          if (!declaredDeps.has(basePkg)) {
            errors.push(
              `[${pkgName}] ${relFile}: package.json に未宣言のワークスペース依存があります (${basePkg})`,
            );
          }
          edges.add(basePkg);
        }
      }
    }
  }

  const cycle = findCycle(graph);
  if (cycle) {
    errors.push(`パッケージ間に循環依存が存在します: ${cycle.join(" -> ")}`);
  }

  if (errors.length > 0) {
    console.error("[check_dependencies] 依存方向検査に失敗しました:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `[check_dependencies] OK: ${pkgDirs.length} パッケージの依存方向・Zero-Dependency 制約・未宣言依存を確認しました。`,
  );
}

await main();
