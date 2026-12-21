import { readFileSync } from "node:fs";
import { Files } from "files-sdk";
import { neon } from "files-sdk/neon";

// Load .env.local (quoted values supported)
const envText = readFileSync(".env.local", "utf8");
for (const line of envText.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eq = trimmed.indexOf("=");
  if (eq < 0) continue;
  const key = trimmed.slice(0, eq).trim();
  let val = trimmed.slice(eq + 1).trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  }
  process.env[key] = val;
}

const bucket = "uploads";
const key = "test/hello.txt";
const content = "Hello from Neon Object Storage! " + new Date().toISOString();

const files = new Files({ adapter: neon({ bucket }) });

console.log("Uploading...");
await files.upload(key, content, { contentType: "text/plain" });
console.log("Uploaded:", key);

console.log("Listing...");
const listed = await files.list({ prefix: "test/" });
console.log("List result:", JSON.stringify(listed, (k, v) => (typeof v === "string" && v.length > 80 ? v.slice(0, 80) + "..." : v), 2));

console.log("Downloading...");
const downloaded = await files.download(key);
const text = await downloaded.text();
console.log("Downloaded contents:", text);

console.log("Exists?", await files.exists(key));
console.log("DONE");
