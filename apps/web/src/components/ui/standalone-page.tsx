import type { ReactNode } from "react";

export function StandalonePage({ children }: { readonly children: ReactNode }) {
  return (
    // The page owns scrolling because root cannot scroll; safe centering keeps oversized cards top-aligned.
    <div className="flex h-full items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background px-4 py-10 text-foreground sm:px-6">
      <section className="dialog-glass w-full max-w-xl rounded-2xl border p-6">{children}</section>
    </div>
  );
}

export function StandalonePageHeader({
  context,
  title,
  description,
}: {
  readonly context?: ReactNode;
  readonly title: ReactNode;
  readonly description: ReactNode;
}) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-3 text-muted-foreground">
        <span
          className="flex items-center gap-2 font-bold tracking-widest uppercase text-foreground"
          role="img"
          // oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark
          aria-label="Dockyard 7"
        >
          <span className="inline-flex size-5 items-center justify-center rounded-xs bg-primary font-mono text-3xs font-extrabold text-primary-foreground">
            {"D7"}
          </span>
          <span className="text-sm">
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
            {"DOCKYARD 7"}
          </span>
        </span>
        {context ? <span className="text-sm">{context}</span> : null}
      </div>
      <h1 className="mt-6 text-xl leading-tight font-semibold">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{description}</p>
    </>
  );
}
