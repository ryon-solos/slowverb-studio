import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

await mkdir(dist, { recursive: true });
await copyFile(join(root, "app", "static", "index.html"), join(dist, "index.html"));
console.log("static UI copied to dist/index.html");
