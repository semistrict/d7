import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.edge";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { SelectButton } from "~/components/ui/select";
import { StandalonePage, StandalonePageHeader } from "~/components/ui/standalone-page";
import { randomToken } from "./crypto.ts";

interface Page {
  title: string;
  description: ReactNode;
  children: ReactNode;
  status?: number;
  error?: string | null;
  consent?: boolean;
  script?: string;
}

export function authPage(page: Page): Response {
  const nonce = randomToken();
  const html = renderToStaticMarkup(
    <html lang="en" className="h-full">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${page.title} · Dockyard 7`}</title>
        <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
        <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
        <script nonce={nonce}>
          {
            'if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.classList.add("dark")'
          }
        </script>
        <link
          rel="stylesheet"
          href={import.meta.env.DEV ? "/src/lib/auth.css" : "/assets/dockyard-auth.css"}
        />
      </head>
      <body className="h-full">
        <StandalonePage>
          <StandalonePageHeader title={page.title} description={page.description} />
          <div className="mt-5 grid min-w-0 gap-4 text-sm wrap-anywhere sm:mt-6 sm:gap-5">
            {page.error && (
              <Alert variant="error" role="alert">
                <AlertDescription>{page.error}</AlertDescription>
              </Alert>
            )}
            {page.children}
          </div>
        </StandalonePage>
        {page.script && <script nonce={nonce}>{page.script}</script>}
      </body>
    </html>,
  );
  return new Response("<!doctype html>" + html, {
    status: page.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      // Device sign-in redirects the form to its validated local callback.
      "Content-Security-Policy": `default-src 'none'; img-src 'self' data:; style-src 'self'; font-src 'self' data:; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'${page.consent ? "; form-action 'self'" : ""}`,
    },
  });
}

// Native selection works before any client runtime loads, including in the local login form.
export function AuthSelect({ children, ...props }: React.ComponentProps<"select">) {
  return (
    <SelectButton
      size="lg"
      render={({ className }) => (
        <select className={className} {...props}>
          {children}
        </select>
      )}
    />
  );
}
