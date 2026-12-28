import { SquarePenIcon } from "@/components/icons";
import { trackEvent } from "@/lib/analytics";
import { gitConfig, repoUrl } from "@/lib/shared";

export function EditOnGitHub({ path }: { path: string }) {
  return (
    <a
      href={`${repoUrl}/edit/${gitConfig.branch}/${path}`}
      target="_blank"
      rel="noreferrer noopener"
      onClick={() => trackEvent("docs-edit-github", { path })}
      className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
    >
      <SquarePenIcon className="size-3.5 shrink-0" />
      Edit this page on GitHub
    </a>
  );
}
