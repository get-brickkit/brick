import { site } from "@/lib/site";

/** Set by the build of the `beta` branch on Cloudflare, so it is gone once `beta` merges into `main`. */
export const isBetaSite = import.meta.env.VITE_BETA_SITE === "true";

export function BetaNotice() {
  return (
    <aside
      aria-label="Beta documentation"
      className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-b border-border bg-background px-4 py-2 text-center text-sm text-foreground"
    >
      <span>
        These docs are for the beta. Install every Brick package with{" "}
        <code className="font-mono">@beta</code>, such as{" "}
        <code className="font-mono">bun add @brickkit/core@beta</code>.
      </span>
      <a className="underline underline-offset-4" href={`${site.url}/docs`}>
        Stable docs
      </a>
    </aside>
  );
}
