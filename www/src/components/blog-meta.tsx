import { formatDate } from "@/lib/date";

export function BlogMeta({
  date,
  category,
  version,
}: {
  date: string;
  category: "release" | "guide";
  version?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 self-start font-mono text-xs text-muted-foreground">
      <span className="border border-border px-2 py-1 font-sans text-foreground">
        {category === "release" ? "Framework update" : "Building with BrickKit"}
      </span>
      <time dateTime={date}>{formatDate(date)}</time>
      {version && <span>v{version}</span>}
    </div>
  );
}
