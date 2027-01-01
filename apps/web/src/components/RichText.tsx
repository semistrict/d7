import { useContext } from "react";

import { literalMarkdown } from "~/markdown/literalMarkdown";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { WorkstreamPanelRefContext } from "./cloud/multiplayer/workstreamPanelRef";
import ChatMarkdown from "./ChatMarkdown";
import type { RichTextProps } from "./richContent";

const RICH_TEXT_EXTENSIONS: MarkdownExtensions = {
  userMessage: true,
};

const TYPED_TEXT_EXTENSIONS: MarkdownExtensions = {
  userMessage: true,
  leadingWhitespace: true,
};

const INERT_RICH_TEXT_EXTENSIONS: MarkdownExtensions = {
  userMessage: true,
  inert: true,
  html: "text",
};

/**
 * Text outside a conversation, whoever wrote it: toasts, banners, cards, rows and dialogs. It
 * renders as chat does, so Markdown, URLs, `@mentions` and links to threads, workstreams, tasks,
 * issues and pull requests all work. See docs/internals/10_web-ui.md#text.
 */
export function RichText({
  text,
  inline = false,
  inert = false,
  typed = false,
  literal = false,
  environmentId,
  className,
}: RichTextProps) {
  const workstreamPanelRef = useContext(WorkstreamPanelRefContext);
  if (!text) return null;
  return (
    <ChatMarkdown
      text={literal ? literalMarkdown(text) : text}
      cwd={undefined}
      environmentId={environmentId}
      pullRequestPanelRef={workstreamPanelRef ?? undefined}
      inline={inline}
      lineBreaks={!inline}
      parseRawHtml={false}
      extensions={
        inert
          ? INERT_RICH_TEXT_EXTENSIONS
          : typed || literal
            ? TYPED_TEXT_EXTENSIONS
            : RICH_TEXT_EXTENSIONS
      }
      {...(className === undefined ? {} : { className })}
    />
  );
}

/** For `RichTextContext`. */
export const renderRichText = (props: RichTextProps) => <RichText {...props} />;
