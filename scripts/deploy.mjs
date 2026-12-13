import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [stage, action, extra] = process.argv.slice(2);
if (!["staging", "production"].includes(stage) || !["prepare", "publish"].includes(action) || extra !== undefined) {
  throw new Error("Usage: npm run deploy -- <staging|production> <prepare|publish>");
}

const root = fileURLToPath(new URL("../", import.meta.url));
const name = stage === "production" ? "dompet-family-api" : "dompet-family-api-staging";
const databaseName = stage === "production" ? "dompet-family-production" : "dompet-family-staging";
const configFile = join(root, `.wrangler-${stage}.json`);
const config = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
const databaseId = process.env.D1_DATABASE_ID;
if (databaseId && (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(databaseId) ||
  databaseId === config.d1_databases[0].database_id)) {
  throw new Error("D1_DATABASE_ID must identify the remote D1 database for this environment");
}
config.name = name;
config.workers_dev = action !== "prepare";
config.d1_databases = [{
  binding: "DB", database_name: databaseName, ...(databaseId && { database_id: databaseId }),
}];
config.secrets = { required: ["JWT_SECRET"] };
writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);

const args = [
  join(root, "node_modules", "wrangler", "bin", "wrangler.js"), "deploy", "--config", configFile,
];
const secret = process.env.DOMPET_DEPLOY_JWT_SECRET;
if (secret && Buffer.byteLength(secret) < 32) throw new Error("The Cloudflare JWT secret must have at least 32 bytes");
const secretDir = secret ? mkdtempSync(join(tmpdir(), "dompet-deploy-")) : undefined;
const secretFile = secretDir && join(secretDir, "secrets.json");
let result;
try {
  if (secretFile) {
    writeFileSync(secretFile, JSON.stringify({ JWT_SECRET: secret }), { mode: 0o600 });
    args.push("--secrets-file", secretFile);
  }
  const env = { ...process.env, WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" };
  delete env.DOMPET_DEPLOY_JWT_SECRET;
  delete env.JWT_SECRET;
  result = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
} finally {
  if (secretFile) rmSync(secretFile, { force: true });
  if (secretDir) rmdirSync(secretDir);
}
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
