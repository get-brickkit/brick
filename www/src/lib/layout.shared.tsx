import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

import { appName, repoUrl } from "./shared";

export function baseOptions(): BaseLayoutProps {
  return {
    githubUrl: repoUrl,
    nav: {
      title: appName,
    },
  };
}
