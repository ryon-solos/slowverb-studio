/* Durable job metadata and media storage.
 *
 * Production uses Netlify Blobs. Local development/tests set
 * SLOWVERB_STORE_DIR and use a plain directory so no Netlify context is needed.
 */
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { getStore } from "@netlify/blobs";

const localRoot = process.env.SLOWVERB_STORE_DIR || "";
const useLocal = Boolean(localRoot);
let blobStore = null;

function store() {
  if (!blobStore) {
    blobStore = getStore({ name: "slowverb", consistency: "strong" });
  }
  return blobStore;
}

function localPath(key) {
  const safe = key.replace(/\.\./g, "_").replace(/^\/+/, "");
  return join(localRoot, safe);
}

async function walk(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(root, full)));
    else if (entry.isFile()) out.push(relative(root, full).split("\\").join("/"));
  }
  return out;
}

export async function getJSON(key) {
  if (useLocal) {
    try {
      return JSON.parse(await readFile(localPath(key), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  return store().get(key, { type: "json", consistency: "strong" });
}

export async function setJSON(key, value) {
  if (useLocal) {
    const path = localPath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
    return;
  }
  await store().setJSON(key, value);
}

export async function getBuffer(key) {
  if (useLocal) {
    try {
      return await readFile(localPath(key));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  const data = await store().get(key, { type: "arrayBuffer", consistency: "strong" });
  return data ? Buffer.from(data) : null;
}

export async function setBuffer(key, buffer) {
  if (useLocal) {
    const path = localPath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, buffer);
    return;
  }
  await store().set(key, new Blob([buffer]), { metadata: { size: buffer.length } });
}

export async function deleteKey(key) {
  if (useLocal) {
    await rm(localPath(key), { force: true });
    return;
  }
  await store().delete(key);
}

export async function listKeys(prefix) {
  if (useLocal) {
    try {
      const keys = await walk(localRoot);
      return keys.filter((key) => key.startsWith(prefix));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  const { blobs } = await store().list({ prefix });
  return blobs.map((blob) => blob.key);
}

export async function statKey(key) {
  if (useLocal) {
    try {
      const info = await stat(localPath(key));
      return { size: info.size };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  const meta = await store().getMetadata(key, { consistency: "strong" });
  return meta ? { etag: meta.etag, metadata: meta.metadata, size: meta.metadata?.size ?? null } : null;
}

export async function deletePrefix(prefix) {
  const keys = await listKeys(prefix);
  await Promise.all(keys.map((key) => deleteKey(key)));
}

export async function readMedia(key) {
  return getBuffer(key);
}

export async function writeMedia(key, buffer) {
  await setBuffer(key, buffer);
}

export async function mediaStream(key, start, end) {
  if (useLocal) {
    return createReadStream(localPath(key), { start, end });
  }
  const buffer = await getBuffer(key);
  if (!buffer) return null;
  return buffer.subarray(start, end + 1);
}
