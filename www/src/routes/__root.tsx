import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
  useMatches,
  useRouterState,
} from "@tanstack/react-router";
import appCss from "@/styles/app.css?url";
import { useIconMotion } from "@/lib/icon-motion";
import { useIdlePreload } from "@/lib/idle-preload";
import { RootProvider } from "fumadocs-ui/provider/tanstack";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { BetaNotice, isBetaSite } from "@/components/beta-notice";
import { site } from "@/lib/site";
import { marketingPages, socialMeta } from "@/lib/social";

const shellMeta = [
  ...(isBetaSite ? [{ name: "robots", content: "noindex" }] : []),
  { charSet: "utf-8" },
  { name: "viewport", content: "width=device-width, initial-scale=1" },
  {
    name: "theme-color",
    media: "(prefers-color-scheme: light)",
    content: "#ffffff",
  },
  {
    name: "theme-color",
    media: "(prefers-color-scheme: dark)",
    content: "#000000",
  },
];

const shellLinks = [
  { rel: "stylesheet", href: appCss },
  { rel: "icon", sizes: "48x48", href: "/favicon.ico" },
  { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
];

function isNotFoundPage(
  matches: readonly { status: string; _notFound?: boolean }[],
) {
  return matches.some(
    (match) => match.status === "notFound" || match._notFound,
  );
}

export const Route = createRootRoute({
  head: ({ matches }) => {
    if (isNotFoundPage(matches)) {
      return {
        meta: [
          { title: "Page not found" },
          { name: "robots", content: "noindex" },
          ...shellMeta,
        ],
        links: shellLinks,
      };
    }
    return {
      meta: [
        ...socialMeta({ ...marketingPages["/"], path: "/" }),
        ...shellMeta,
      ],
      links: shellLinks,
    };
  },
  headers: ({ matches }) =>
    isNotFoundPage(matches) ? { "X-Robots-Tag": "noindex" } : undefined,
  component: RootComponent,
});

function RootComponent() {
  useIconMotion();
  useIdlePreload();
  // The page on the screen, not the address: the address changes at the click,
  // and the frame must not change before the page inside it does.
  const pathname = useMatches({
    select: (matches) => matches.at(-1)?.pathname ?? "/",
  });
  const notFound = useRouterState({
    select: (state) => isNotFoundPage(state.matches),
  });
  // A missing page has no sidebar of its own, so it gets the site's header.
  const isDocs = !notFound && pathname.startsWith("/docs");
  const isTutorial = !notFound && pathname.startsWith("/tutorial");
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
        {notFound ? null : (
          <link
            rel="canonical"
            href={new URL(pathname.replace(/\/+$/, "") || "/", site.url).href}
          />
        )}
        <script
          defer
          src="https://unami.rega.run/script.js"
          data-website-id="40d976e9-29ab-42b6-a777-b3a126a87e19"
          data-domains={new URL(site.url).hostname}
        />
      </head>
      <body className="flex min-h-screen flex-col bg-background text-foreground antialiased">
        <RootProvider>
          {isDocs ? (
            <div className="brick-site brick-docs-site flex min-h-svh flex-col">
              {isBetaSite ? <BetaNotice /> : null}
              <Outlet />
            </div>
          ) : isTutorial ? (
            // The workspace fills the window, with no site header or footer.
            <div className="brick-site flex h-svh flex-col">
              {isBetaSite ? <BetaNotice /> : null}
              <Outlet />
            </div>
          ) : (
            <div className="brick-site flex min-h-svh flex-col">
              {isBetaSite ? <BetaNotice /> : null}
              <SiteHeader />
              <div className="frame flex flex-1 flex-col">
                <Outlet />
              </div>
              <SiteFooter />
            </div>
          )}
        </RootProvider>
        <Scripts />
      </body>
    </html>
  );
}
