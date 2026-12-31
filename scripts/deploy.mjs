import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

const usage = "Usage: ./run.sh --development|--production [--env-file PATH] [--check]";
const root = realpathSync(process.cwd());

function command(file, args, { env, quiet = false, input } = {}) {
  const result = spawnSync(file, args, {
    cwd: root, env, input, encoding: "utf8",
    stdio: quiet ? ["pipe", "pipe", "pipe"] : "inherit",
  });
  if (result.error || result.status !== 0) {
    throw new Error(file + " failed (" + args[0] + ").");
  }
  return result.stdout;
}

function readConfig(path) {
  try {
    const source = readFileSync(path, "utf8");
    if (!source.trim()) throw new Error();
    return parseEnv(source);
  } catch {
    throw new Error("Missing, empty or unreadable environment file: " + path);
  }
}

function deploy(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const mode = args.shift();
  if (mode !== "--production" && mode !== "--development") throw new Error(usage);
  const production = mode === "--production";
  let envFile, check = false;
  while (args.length) {
    const option = args.shift();
    if (option === "--check" && !check) check = true;
    else if (option === "--env-file" && !envFile && args[0] && !args[0].startsWith("--")) envFile = args.shift();
    else throw new Error(usage);
  }
  const productionFiles = [".env", ".env.local", ".env.production", ".env.production.local"];
  const developmentFiles = [".env.development", ".env.development.local"];
  const selectedFile = resolve(root, envFile ?? (production ? ".env" : ".env.development.local"));
  const fileIdentity = file => existsSync(file) ? realpathSync(file) : file;
  if (!production && productionFiles.some(path => fileIdentity(resolve(root, path)) === fileIdentity(selectedFile))) {
    throw new Error("Development requires a separate environment file and database.");
  }
  if (production && developmentFiles.some(path => fileIdentity(resolve(root, path)) === fileIdentity(selectedFile))) {
    throw new Error("Production cannot use a development environment file.");
  }
  const config = readConfig(selectedFile);
  for (const key of ["DATABASE_URL", "SECRET_KEY"]) {
    if (!config[key]?.trim()) throw new Error(key + " is missing from the selected environment file.");
  }
  let db;
  try { db = new URL(config.DATABASE_URL); } catch { /* do not print the URL */ }
  if (!db || !["postgres:", "postgresql:"].includes(db.protocol) || !db.hostname || db.pathname.length < 2) {
    throw new Error("DATABASE_URL must be a PostgreSQL URL with a host and database name.");
  }
  if (!production) {
    // Comparing the database identity (not credentials or schema) also catches
    // an accidentally copied production URL in a development dotenv file.
    const dbIdentity = url => {
      let database = url.pathname;
      try { database = decodeURIComponent(database); } catch { /* malformed escapes do not print the URL */ }
      return [url.hostname.toLowerCase(), url.port || "5432", database].join("|");
    };
    for (const file of productionFiles) {
      let other;
      try { other = new URL(readConfig(resolve(root, file)).DATABASE_URL); } catch { continue; }
      if (dbIdentity(other) === dbIdentity(db))
        throw new Error("Development and a local production environment file target the same database.");
    }
  }
  if (!!config.BAPI_KEY?.trim() !== !!config.BAPI_SEC?.trim()) {
    throw new Error("Set both BAPI_KEY and BAPI_SEC, or neither.");
  }
  for (const path of ["package-lock.json", "prisma/schema.prisma"]) {
    try { readFileSync(resolve(root, path)); }
    catch { throw new Error("Missing repository prerequisite: " + path); }
  }
  command("npm", ["--version"], { quiet: true });
  const env = { ...process.env, ...config, NODE_ENV: production ? "production" : "development" };
  if (!production) {
    env.BAPI_KEY = config.BAPI_KEY ?? "";
    env.BAPI_SEC = config.BAPI_SEC ?? "";
  }
  let pm2 = [];
  if (production) {
    try {
      pm2 = JSON.parse(command("pm2", ["jlist"], { env, quiet: true }));
      if (!Array.isArray(pm2)) throw new Error();
    } catch { throw new Error("PM2 is required for production; could not list its processes."); }
    for (const name of ["app", "dagobert-paper", "dagobert-backtest-candles", "dagobert-strategy-training"]) {
      const entries = pm2.filter(entry => entry.name === name);
      let fromThisRepo = false;
      try { fromThisRepo = entries.length === 1 && realpathSync(entries[0].pm2_env.pm_cwd) === root; }
      catch { /* do not restart an unrecognized process */ }
      if (entries.length && !fromThisRepo) throw new Error("PM2 process " + name + " is not uniquely associated with this checkout.");
    }
  }
  if (check) {
    console.log("Configuration and local tooling checks passed. No database changes, builds or restarts ran.");
    return;
  }
  command("npm", ["ci", "--include=dev"], { env });
  const prisma = ["node_modules/prisma/build/index.js"];
  try {
    command(process.execPath, [...prisma, "db", "execute", "--schema", "prisma/schema.prisma", "--stdin"], {
      env, quiet: true, input: "SELECT 1;\n",
    });
  } catch { throw new Error("PostgreSQL connection check failed. Verify DATABASE_URL and server access."); }
  if (production) command("npm", ["run", "build"], { env });
  // Apply checked-in migrations without allowing Prisma to reset the database.
  command(process.execPath, [...prisma, "migrate", "deploy"], { env });
  if (!production) {
    command("npm", ["run", "dev"], { env });
    return;
  }
  if (pm2.some(entry => entry.name === "app")) command("pm2", ["restart", "app", "--update-env"], { env });
  else command("pm2", ["start", "npm", "--name", "app", "--", "start"], { env });
  if (pm2.some(entry => entry.name === "dagobert-paper")) {
    command("pm2", ["restart", "dagobert-paper", "--update-env"], { env });
  } else console.log("Paper worker is not registered in PM2; no worker was started.");
  if (pm2.some(entry => entry.name === "dagobert-backtest-candles")) {
    command("pm2", ["restart", "dagobert-backtest-candles", "--update-env"], { env });
  } else {
    command("pm2", ["start", "npm", "--name", "dagobert-backtest-candles", "--", "run", "backtest-candles:worker"], { env });
  }

  if (pm2.some(entry => entry.name === "dagobert-strategy-training")) {
    command("pm2", ["restart", "dagobert-strategy-training", "--update-env"], { env });
  } else {
    command("pm2", ["start", "npm", "--name", "dagobert-strategy-training", "--", "run", "strategy-training:worker"], { env });
  }

}

try { deploy(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
