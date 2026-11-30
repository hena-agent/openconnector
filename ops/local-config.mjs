import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const makeSecret = () => randomBytes(32).toString("hex");

async function createEnv(file, template, customize) {
  const example = await readFile(new URL(template, root), "utf8");
  try {
    await writeFile(new URL(file, root), customize(example), { flag: "wx", mode: 0o600 });
    console.log(`${file}: created`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    console.log(`${file}: kept existing file`);
  }
}

await createEnv(".env", ".env.example", (example) => example
  .replace(/^CONNECTOR_ENCRYPTION_KEY=$/m, `CONNECTOR_ENCRYPTION_KEY=${makeSecret()}`)
  .replace(/^# (S3_[A-Z_]+=)/gm, "$1"));

await createEnv(".env.admin", ".env.admin.example", (example) => example
  .replace(/^CONNECTOR_ADMIN_TOKEN=$/m, `CONNECTOR_ADMIN_TOKEN=${makeSecret()}`));

console.log("Read CONNECTOR_ADMIN_TOKEN from .env.admin to sign in. Provider keys and BYOK are not configured by this command.");
