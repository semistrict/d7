import { use, useContext } from "react";

import { literalMarkdown } from "~/markdown/literalMarkdown";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { CiteableProseContext } from "./chat/ProseSelectionScope";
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
 * issues and pull requests all work. Inside a `CiteableProseRegion`, non-inline, non-inert blocks
 * are automatically citeable and askable in side chat. See docs/internals/10_web-ui.md#text.
 */
export function RichText({
  text,
  inline = false,
  inert = false,
  typed = false,
  literal = false,
  citeable,
  quoteSourceLabel,
  environmentId,
  className,
}: RichTextProps) {
  const workstreamPanelRef = useContext(WorkstreamPanelRefContext);
  const autoCiteable = use(CiteableProseContext);
  if (!text) return null;
  const shouldMarkCiteable =
    citeable === true || (citeable !== false && autoCiteable && !inline && !inert);
  const markdown = (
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
  if (!shouldMarkCiteable) return markdown;
  return (
    <div data-quote-source={quoteSourceLabel ?? ""}>
      <CiteableProseContext value={false}>{markdown}</CiteableProseContext>
    </div>
  );
}

/** For `RichTextContext`. */
export const renderRichText = (props: RichTextProps) => <RichText {...props} />;
