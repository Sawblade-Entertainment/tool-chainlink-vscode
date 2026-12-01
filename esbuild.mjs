import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const shared = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

// The extension itself; `vscode` is provided by the editor at runtime.
const extension = {
  ...shared,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  external: ["vscode"],
};

// The pure helpers, bundled separately so `node --test` can load them without VS Code.
const lib = {
  ...shared,
  entryPoints: ["src/lib.ts"],
  outfile: "dist/lib.js",
};

if (watch) {
  const contexts = await Promise.all([esbuild.context(extension), esbuild.context(lib)]);
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  await Promise.all([esbuild.build(extension), esbuild.build(lib)]);
}
