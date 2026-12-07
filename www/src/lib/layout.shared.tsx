import type {
  BaseLayoutProps,
  LinkItemType,
} from "@fumadocs/base-ui/layouts/shared";

import { appName, repoUrl } from "./shared";

export function baseOptions(): BaseLayoutProps {
  return {
    githubUrl: repoUrl,
    nav: {
      title: appName,
    },
  };
}
export const links: LinkItemType[] = [
  { active: "url", text: "Blog", url: "/blog" },
  {
    active: "url",
    text: "Docs",
    url: "/docs",
  },
  {
    active: "url",
    text: "CLI",
    url: "/docs/cli",
  },
  {
    active: "url",
    text: "Dashboard",
    url: "/docs/dashboard/build-an-extension",
  },
  {
    active: "url",
    text: "Client",
    url: "/docs/client",
  },
  {
    active: "url",
    text: "Plugins",
    url: "/docs/plugins",
  },
  {
    active: "url",
    text: "Guides",
    url: "/docs/guides",
  },
  {
    active: "url",
    text: "Reference",
    url: "/docs/reference",
  },
];
