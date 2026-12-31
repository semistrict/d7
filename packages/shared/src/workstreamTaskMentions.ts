import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseWorkstreamLinkHref } from "./workstreamLinks.ts";

const parser = unified().use(remarkParse);

export function workstreamTaskMentions(texts: readonly (string | null | undefined)[]) {
  const targets = new Map<string, string>();
  for (const text of texts) {
    if (!text?.includes("/workstreams/")) continue;
    const definitions = new Map<string, string>();
    const references = new Set<string>();
    const add = (url: string) => {
      const link = parseWorkstreamLinkHref(url);
      if (link?.itemId) targets.set(link.itemId, link.workstreamId);
    };
    const visit = (node: Root | RootContent) => {
      if (node.type === "link") add(node.url);
      if (node.type === "linkReference") references.add(node.identifier);
      if (node.type === "definition" && !definitions.has(node.identifier))
        definitions.set(node.identifier, node.url);
      if ("children" in node) for (const child of node.children) visit(child);
    };
    visit(parser.parse(text));
    for (const id of references) {
      const url = definitions.get(id);
      if (url) add(url);
    }
  }
  return targets;
}
