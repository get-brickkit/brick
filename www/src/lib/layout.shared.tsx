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
  { text: "Blog", url: "/blog" },
  { text: "Docs", url: "/docs" },
  { text: "CLI", url: "/docs/cli" },
  { text: "Dashboard", url: "/docs/dashboard/build-an-extension" },
  { text: "Client", url: "/docs/client" },
  { text: "Plugins", url: "/docs/plugins" },
  { text: "Guides", url: "/docs/guides" },
  { text: "Reference", url: "/docs/reference" },
];
