/* Minimal local harness for the Netlify Server handler.
 *
 * It adapts Node's HTTP request/response to the Fetch API and supplies a
 * waitUntil() context, matching the part of Netlify Server that the app uses.
 * For the closest production preview, `npx netlify dev` is also supported.
 */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
const distIndex = join(root, "dist", "index.html");

process.env.SLOWVERB_STORE_DIR =
  process.env.SLOWVERB_STORE_DIR || join(tmpdir(), "slowverb-local-store");

const { default: handler } = await import(
  pathToFileURL(join(root, "netlify", "server", "index.mjs")).href
);

const pending = new Set();

function toHeaders(raw) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  return headers;
}

async function serveIndex(req, res) {
  try {
    const info = await stat(distIndex);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Length", String(info.size));
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    await streamPipeline(createReadStream(distIndex), res);
    return true;
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      if (await serveIndex(req, res)) return;
    }

    const init = {
      method: req.method,
      headers: toHeaders(req.headers),
      redirect: "manual",
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      init.body = Readable.toWeb(req);
      init.duplex = "half";
    }
    const request = new Request(url, init);
    const context = {
      ip: req.socket.remoteAddress || "local",
      url,
      waitUntil(promise) {
        pending.add(promise);
        promise.finally(() => pending.delete(promise));
      },
    };

    const response = await handler(request, context);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") {
        res.setHeader("Set-Cookie", response.headers.getSetCookie());
      } else {
        res.setHeader(key, value);
      }
    });

    if (!response.body || req.method === "HEAD") {
      res.end();
      return;
    }
    await streamPipeline(Readable.fromWeb(response.body), res);
  } catch (error) {
    console.error("local server error", error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify({
      ok: false,
      job_id: null,
      status: null,
      data: {},
      error: { code: "INTERNAL", message: "Local harness error." },
      next_action: "Check the terminal running npm run dev:local.",
    }));
  }
});

server.listen(port, host, () => {
  console.log(`SlowVerb local server: http://${host}:${port}`);
  console.log(`store: ${process.env.SLOWVERB_STORE_DIR}`);
});

async function shutdown() {
  console.log(`waiting for ${pending.size} background task(s)…`);
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
