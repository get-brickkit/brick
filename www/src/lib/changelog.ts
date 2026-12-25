import { parseChangelog, type Release } from "../../../scripts/changelog";
import markdown from "../../../CHANGELOG.md?raw";

const files = import.meta.glob("/public/avatars/*.jpg");

export interface ReleaseEntry extends Release {
  /** GitHub logins that the section names, each once. `avatar` is a file of this site. */
  readonly people: readonly { login: string; avatar?: string }[];
}

export const releases: readonly ReleaseEntry[] = parseChangelog(markdown).map(
  (release) => ({
    ...release,
    people: [
      ...new Set(
        [...release.body.matchAll(/\[@([\w-]+)\]/g)].map((match) => match[1]!),
      ),
    ].map((login) => ({
      login,
      avatar:
        `/public/avatars/${login}.jpg` in files
          ? `/avatars/${login}.jpg`
          : undefined,
    })),
  }),
);
