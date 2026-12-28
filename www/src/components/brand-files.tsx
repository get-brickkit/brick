import * as React from "react";

import { CheckIcon, CopyIcon, DownloadIcon, XIcon } from "@/components/icons";
import { trackEvent } from "@/lib/analytics";
import {
  copyImage,
  copyText,
  fetchOk,
  useCopy,
  useCopyStatus,
  type CopyStatus,
} from "@/lib/clipboard";

export type BrandFile = { label: string; href: string };

const statusIcon = { idle: CopyIcon, copied: CheckIcon, failed: XIcon };
const statusText = { idle: "Copy", copied: "Copied", failed: "Copy failed" };

function Status({ status }: { status: CopyStatus }) {
  const Icon = statusIcon[status];
  return (
    <>
      <Icon className="size-3.5" aria-hidden="true" />
      {statusText[status]}
    </>
  );
}

function CopyFile({ name, href }: { name: string; href: string }) {
  const picture = href.endsWith(".png");
  const { status, copy } = useCopyStatus(() =>
    picture
      ? copyImage(href)
      : copyText(fetchOk(href).then((response) => response.text())),
  );
  // A browser can't put an ICO on the clipboard.
  if (!picture && !href.endsWith(".svg")) return null;
  return (
    <button
      type="button"
      aria-live="polite"
      onClick={() =>
        void copy().then((ok) => {
          if (ok) trackEvent("copy-brand-file");
        })
      }
    >
      <Status status={status} />
      <span className="sr-only">{name}</span>
    </button>
  );
}

/**
 * Choose a format, then copy or download it. An SVG copies as code and a PNG as a picture.
 * The download has no `data-umami-event`: on a link, Umami opens the address itself, and `download` is lost.
 */
export function BrandFiles({
  name,
  files,
}: {
  name: string;
  files: readonly [BrandFile, ...BrandFile[]];
}) {
  const [label, setLabel] = React.useState(files[0].label);
  const file = files.find((each) => each.label === label) ?? files[0];
  return (
    <div className="brand-files">
      <h3>{name}</h3>
      <div role="group" aria-label={`Format of ${name}`}>
        {files.map((each) => (
          <button
            key={each.label}
            type="button"
            aria-pressed={each === file}
            onClick={() => setLabel(each.label)}
          >
            {each.label}
          </button>
        ))}
      </div>
      {/* The key gives each file its own "Copied". */}
      <CopyFile
        key={file.href}
        name={`${name}, ${file.label}`}
        href={file.href}
      />
      <a
        href={file.href}
        download
        onClick={() => trackEvent("download-brand-file")}
      >
        <DownloadIcon className="size-3.5" />
        Download
        <span className="sr-only">
          {name}, {file.label}
        </span>
      </a>
    </div>
  );
}

/** A color as large as a wall. A press copies its value. */
export function BrandColor({
  name,
  value,
  light,
}: {
  name: string;
  value: string;
  light?: boolean;
}) {
  const text = React.useRef<HTMLElement>(null);
  const { status, copy } = useCopy(value, text);
  return (
    <button
      type="button"
      className="brand-color"
      style={{ background: value }}
      data-light={light || undefined}
      onClick={() => void copy()}
    >
      <span>{name}</span>
      <span aria-live="polite">
        <Status status={status} />
      </span>
      <code ref={text}>{value}</code>
    </button>
  );
}
