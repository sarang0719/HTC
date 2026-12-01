import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile } from "fs/promises";
import { existsSync } from "fs";
import { execSync } from "child_process";
import path from "path";

// server deps to bundle to reduce openat(2) syscalls
// which helps cold start times
const allowlist = [
  "@google/generative-ai",
  "axios",
  "connect-pg-simple",
  "cors",
  "date-fns",
  "drizzle-orm",
  "drizzle-zod",
  "express",
  "express-rate-limit",
  "express-session",
  "jsonwebtoken",
  "memorystore",
  "multer",
  "nanoid",
  "nodemailer",
  "openai",
  "passport",
  "passport-local",
  "pg",
  "stripe",
  "uuid",
  "ws",
  "xlsx",
  "zod",
  "zod-validation-error",
];

async function buildAll() {
  await rm("dist", { recursive: true, force: true });

  console.log("building client...");
  await viteBuild();

  console.log("building server...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];
  const externals = allDeps.filter((dep) => !allowlist.includes(dep));

  await esbuild({
    entryPoints: ["server/index.ts"],
    platform: "node",
    bundle: true,
    format: "cjs",
    outfile: "dist/index.cjs",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    minify: false,
    minifyWhitespace: true,
    minifyIdentifiers: false,
    minifySyntax: false,
    treeShaking: true,
    legalComments: "none",
    external: externals,
    logLevel: "error",
  });

  // Optional Python AI setup only when explicitly requested (avoids exceeding 512MB Render free container limits)
  if (process.env.AUTO_SETUP_PYTHON === "true") {
    const venvPy = path.resolve("python-ai/venv/bin/python");
    const reqFile = path.resolve("python-ai/requirements.txt");
    if (!existsSync(venvPy) && existsSync(reqFile)) {
      console.log("setting up lightweight python-ai runtime for deployment...");
      try {
        execSync("python3 -m venv python-ai/venv && python-ai/venv/bin/pip install --no-cache-dir -r python-ai/requirements.txt", { stdio: "inherit" });
      } catch (venvErr) {
        console.warn("venv setup unavailable, falling back to user pip install...");
        try {
          execSync("python3 -m pip install --no-cache-dir --user -r python-ai/requirements.txt", { stdio: "inherit" });
        } catch (pipErr) {
          console.warn("Python dependency install skipped during build:", pipErr?.message || pipErr);
        }
      }
    }
  }

  // Also include api/index.js for Vercel backwards compatibility
  if (process.env.VERCEL) {
     const { copyFile, mkdir } = await import("fs/promises");
     await mkdir("api", { recursive: true });
     await copyFile("dist/index.cjs", "api/index.js");
  }
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
