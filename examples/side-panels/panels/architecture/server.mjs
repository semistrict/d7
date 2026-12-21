// Serves a stock Excalidraw build plus one JSON file: the diagram, stored in the repo.
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { build } from "esbuild";

const here = import.meta.dirname;
const dist = path.join(here, "dist");
const excalidraw = path.join(here, "node_modules/@excalidraw/excalidraw/dist/prod");
const sceneFile = path.resolve(here, "../../docs/architecture.excalidraw");

await build({
  entryPoints: [path.join(here, "main.jsx")],
  outdir: dist,
  bundle: true,
  splitting: true,
  format: "esm",
  minify: true,
  jsx: "automatic",
  conditions: ["production"],
  define: { "process.env.NODE_ENV": '"production"', "process.env.IS_PREACT": '"false"' },
  loader: { ".woff2": "file" },
  logLevel: "warning",
});

const TYPES = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".woff2": "font/woff2",
};

function resolveAsset(pathname) {
  if (pathname === "/") return path.join(here, "index.html");
  const root = pathname.startsWith("/fonts/") ? excalidraw : dist;
  const file = path.join(root, path.normalize(pathname));
  return file.startsWith(root + path.sep) ? file : null;
}

async function handleScene(request, response) {
  if (request.method === "PUT") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const scene = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    await mkdir(path.dirname(sceneFile), { recursive: true });
    await writeFile(sceneFile, `${JSON.stringify(scene, null, 2)}\n`);
    response.writeHead(204).end();
    return;
  }
  const scene = await readFile(sceneFile, "utf8").catch(() => '{"elements":[]}');
  response.writeHead(200, { "content-type": "application/json" }).end(scene);
}

const server = http.createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://panel").pathname);
    if (pathname === "/api/scene") return await handleScene(request, response);
    const file = resolveAsset(pathname);
    const found = file && (await stat(file).catch(() => null));
    if (!found?.isFile()) return void response.writeHead(404).end("Not found");
    response.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    });
    createReadStream(file).pipe(response);
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});

server.listen(Number(process.env.PORT), process.env.HOST ?? "127.0.0.1");
