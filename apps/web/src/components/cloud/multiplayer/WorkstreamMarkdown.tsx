import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useContext } from "react";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import ChatMarkdown from "../../ChatMarkdown";
import { WorkstreamPanelRefContext } from "./WorkstreamPullRequestPanel";

const WORKSTREAM_MARKDOWN_EXTENSIONS: MarkdownExtensions = {
  userMessage: true,
};

const WORKSTREAM_INERT_MARKDOWN_EXTENSIONS: MarkdownExtensions = {
  userMessage: true,
  inert: true,
};

export function WorkstreamMarkdown({
  text,
  inline = false,
  inert = false,
  environmentId,
  className,
}: {
  readonly text: string;
  readonly inline?: boolean | undefined;
  /** Strips links to plain text when rendered inside a clickable card or link. */
  readonly inert?: boolean | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly className?: string | undefined;
}) {
  const workstreamPanelRef = useContext(WorkstreamPanelRefContext);
  if (!text) return null;
  return (
    <ChatMarkdown
      text={text}
      cwd={undefined}
      environmentId={environmentId}
      pullRequestPanelRef={workstreamPanelRef ?? undefined}
      inline={inline}
      lineBreaks={!inline}
      parseRawHtml={false}
      extensions={inert ? WORKSTREAM_INERT_MARKDOWN_EXTENSIONS : WORKSTREAM_MARKDOWN_EXTENSIONS}
      {...(className === undefined ? {} : { className })}
    />
  );
}
