import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, GitHubIcon } from "@/components/icons";
import { Wordmark } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { buttonVariants } from "@/components/ui/button";
import { site } from "@/lib/site";

const navLink =
  "text-muted-foreground transition-colors hover:text-foreground data-[status=active]:text-foreground data-[status=active]:font-medium";

export function SiteHeader() {
  return (
    <header
      id="site-top"
      className="frame sticky top-0 z-40 flex flex-wrap items-center gap-x-5 gap-y-3"
    >
      <Link to="/">
        <Wordmark />
      </Link>
      <nav className="order-3 flex w-full flex-wrap items-center gap-x-6 gap-y-3 text-sm sm:order-none sm:w-auto">
        <Link to="/docs/$" params={{ _splat: "" }} className={navLink}>
          Docs
        </Link>
        <Link to="/tutorial" className={navLink}>
          Tutorial
        </Link>
        <Link to="/examples" className={navLink}>
          Examples
        </Link>
        <Link to="/blog" className={navLink}>
          Blog
        </Link>
        <Link to="/changelog" className={navLink}>
          Changelog
        </Link>
      </nav>
      <div className="header-actions ml-auto flex items-center gap-2">
        <Link
          to="/docs/$"
          params={{ _splat: "quickstart" }}
          className="home-button home-button-primary header-cta"
        >
          Get started <ArrowRightIcon className="size-3" />
        </Link>
        <div className="header-group">
          <a
            href={site.repo}
            aria-label="GitHub"
            target="_blank"
            rel="noreferrer"
            data-umami-event="github-click"
            data-umami-event-location="header"
            className={buttonVariants({ variant: "ghost", size: "icon" })}
          >
            <GitHubIcon className="size-4" />
          </a>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
