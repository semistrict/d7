// oxlint-disable effecttsgo/node-builtin-import -- standalone Playwright multiplayer E2E harness with no Effect runtime
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { SIDE_PANEL_PAGE_PROTOCOL } from "../../packages/shared/src/sidePanelPage.ts";

/** A page that lists cards and lets anyone add one, speaking Flamingo's embed channel. */
const pageHtml = (id: string) => `<!doctype html><meta charset="utf-8"><h3>${id}</h3>
<ul></ul><button>Add card</button><script>
const list = document.querySelector("ul");
const api = (operation, body) =>
  fetch("/api/" + operation + "/${id}", { method: "POST", body: JSON.stringify(body ?? {}) })
    .then((response) => response.json());
const draw = ({ cards }) =>
  list.replaceChildren(...cards.map((card) => Object.assign(document.createElement("li"), { textContent: card })));
document.querySelector("button").onclick = async () => draw(await api("add", { card: "Added on ${id}" }));
addEventListener("message", async ({ data, ports: [port] }) => {
  if (data?.protocol !== "${SIDE_PANEL_PAGE_PROTOCOL}" || data.type !== "init") return;
  port.onmessage = async ({ data: message }) => {
    if (message.type !== "clone") return;
    const { url } = await api("clone", { key: message.key });
    port.postMessage({ type: "clone-result", id: message.id, ok: true, url });
  };
  draw(await api("read"));
  port.postMessage({ type: "state", state: "ready" });
});
parent.postMessage({ protocol: "${SIDE_PANEL_PAGE_PROTOCOL}", type: "ready" }, "*");
</script>`;

export interface FlamingoStandIn {
  readonly pageUrl: (id: string) => string;
  readonly cards: (pageUrl: string) => ReadonlyArray<string> | undefined;
  readonly stop: () => void;
}

/** Stands in for Flamingo, whose real pages need an account: it keeps each page's cards in memory. */
export async function startFlamingoStandIn(
  pages: Readonly<Record<string, ReadonlyArray<string>>>,
): Promise<FlamingoStandIn> {
  const cardsByPage = new Map(Object.entries(pages).map(([id, cards]) => [id, [...cards]]));
  const copyByKey = new Map<string, string>();
  const pageUrl = (id: string) =>
    `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/s/acme/${id}/`;

  const answer = (operation: string, id: string, body: { card?: string; key?: string }) => {
    const cards = cardsByPage.get(id) ?? [];
    if (operation === "add" && body.card) cards.push(body.card);
    if (operation !== "clone") return { cards };
    const key = body.key ?? "";
    const copy = copyByKey.get(key) ?? `${id}-copy-${copyByKey.size + 1}`;
    if (!copyByKey.has(key)) {
      copyByKey.set(key, copy);
      cardsByPage.set(copy, [...cards]);
    }
    return { url: pageUrl(copy) };
  };

  const server = NodeHttp.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const [, area, second = "", id = ""] = (request.url ?? "").split(/[/?]/);
    if (area === "api") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer(second, id, JSON.parse(body) as { card?: string })));
      return;
    }
    response.setHeader("content-type", "text/html");
    response.end(pageHtml(id));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    pageUrl,
    cards: (url) => cardsByPage.get(new URL(url).pathname.split("/")[3] ?? ""),
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
