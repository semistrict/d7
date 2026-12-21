// Serves the published speedscope build next to a small script that connects it to T3 Code.
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { recordProfile } from "./profile.mjs";

const here = import.meta.dirname;
const speedscope = path.join(here, "node_modules/speedscope/dist/release");
const release = (pattern) =>
  path.join(
    speedscope,
    readdirSync(speedscope).find((name) => pattern.test(name)),
  );

const FILES = {
  "/": [path.join(here, "index.html"), "text/html; charset=utf-8"],
  "/panel.js": [path.join(here, "panel.js"), "text/javascript"],
  "/panel.css": [path.join(here, "panel.css"), "text/css"],
  "/speedscope.css": [release(/^speedscope-.*\.css$/), "text/css"],
  "/speedscope.js": [release(/^speedscope-.*\.js$/), "text/javascript"],
};

let latest = null;

async function handleProfile(request, response) {
  if (request.method === "POST") {
    const recorded = await recordProfile();
    latest = { ...recorded, previousMsPerQuery: latest?.msPerQuery ?? null };
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(latest));
}

const server = http.createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, "http://panel");
    if (pathname === "/api/profile") return await handleProfile(request, response);
    if (!FILES[pathname]) return void response.writeHead(404).end("Not found");
    const [file, type] = FILES[pathname];
    let body = await readFile(file);
    // speedscope has no theme setting, so both of its palettes take overrides from panel.js.
    if (pathname === "/speedscope.js")
      body = body
        .toString()
        .replaceAll(",colorForBucket:", ",...window.hostColors,colorForBucket:");
    response.writeHead(200, { "content-type": type }).end(body);
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});

server.listen(Number(process.env.PORT), process.env.HOST ?? "127.0.0.1");
