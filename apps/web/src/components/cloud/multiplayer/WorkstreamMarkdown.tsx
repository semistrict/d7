import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import ChatMarkdown from "../../ChatMarkdown";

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
  if (!text) return null;
  return (
    <ChatMarkdown
      text={text}
      cwd={undefined}
      environmentId={environmentId}
      inline={inline}
      lineBreaks={!inline}
      parseRawHtml={false}
      extensions={inert ? WORKSTREAM_INERT_MARKDOWN_EXTENSIONS : WORKSTREAM_MARKDOWN_EXTENSIONS}
      {...(className === undefined ? {} : { className })}
    />
  );
}
