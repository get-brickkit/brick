import { createFileRoute } from "@tanstack/react-router";

import { BrandColor, BrandFiles } from "@/components/brand-files";
import { BrandLogos } from "@/components/brand-stage";
import { DownloadIcon } from "@/components/icons";
import { trackEvent } from "@/lib/analytics";
import { knot, knotBox, palette } from "@/lib/brand";
import { wordmark } from "@/lib/brand-wordmark";
import { marketingPages, socialMeta } from "@/lib/social";
import "@/styles/brand.css";

export const Route = createFileRoute("/brand")({
  head: () => ({
    meta: socialMeta({ ...marketingPages["/brand"], path: "/brand" }),
  }),
  component: Brand,
});

/** Widths of the symbol, in pixels. */
const sizes = [72, 60, 48, 38, 30, 24];
const favicons = [16, 32, 48, 64, 96, 128];

const colors = [
  { name: "Black", value: palette.black },
  { name: "Ink", value: palette.ink },
  { name: "Paper", value: palette.paper, light: true },
  { name: "Clay", value: palette.clay, light: true },
  { name: "Brick", value: palette.brick },
];

const artwork = [
  { file: "contours", name: "Contours" },
  { file: "dither", name: "Dither" },
  { file: "bricks", name: "Bricks" },
  { file: "construction", name: "Construction" },
];

const photos = [
  {
    file: "laptop",
    alt: "The knot as a white sticker on a graphite laptop",
  },
  {
    file: "stationery",
    alt: "The logo printed on black and off-white business cards and a letterhead",
  },
  {
    file: "apparel",
    alt: "The knot embroidered on a charcoal sweatshirt and printed on a canvas tote",
  },
];

function Lockup({ width }: { width: number }) {
  const [, , boxWidth] = wordmark.lockupBox.split(" ").map(Number);
  return (
    <svg
      viewBox={wordmark.lockupBox}
      width={(width * boxWidth!) / knotBox.width}
      fill="currentColor"
      aria-hidden="true"
    >
      <path d={`${knot.left} ${knot.right}`} />
      <path transform={wordmark.beside} d={wordmark.path} />
    </svg>
  );
}

function Brand() {
  return (
    <main className="brand-page">
      <BrandLogos>
        <header>
          <h1>Brand</h1>
          <p>Logos, colors and artwork for Brick. Take what you need.</p>
          <a
            href="/brand/brand-kit.zip"
            download
            className="home-button home-button-primary"
            onClick={() => trackEvent("download-brand-kit")}
          >
            <DownloadIcon className="size-4" />
            Download brand kit
          </a>
        </header>
      </BrandLogos>

      <section aria-labelledby="brand-space">
        <h2 id="brand-space">Space and size</h2>
        <p>
          Leave a quarter of the symbol’s width clear on every side. Keep the
          symbol at least 24 px wide, in one color, and never stretch or turn
          it. The <a href="/brand/guidelines.html">printable guide</a> has the
          details.
        </p>
        <ul className="brand-sizes">
          {sizes.map((size) => (
            <li key={size}>
              <span>{size} px</span>
              <Lockup width={size} />
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="brand-favicons">
        <h2 id="brand-favicons">Favicons</h2>
        <ul className="brand-favicons">
          {favicons.map((size) => (
            <li key={size}>
              <img src="/favicon.svg" width={size} height={size} alt="" />
              <span>{size} px</span>
            </li>
          ))}
        </ul>
        <BrandFiles
          name="Favicon"
          files={[
            { label: "SVG", href: "/favicon.svg" },
            { label: "ICO", href: "/favicon.ico" },
            { label: "Apple touch", href: "/apple-touch-icon.png" },
          ]}
        />
      </section>

      <section aria-labelledby="brand-colors">
        <h2 id="brand-colors">Colors</h2>
        <p>Press a color to copy its value.</p>
        <div className="brand-colors">
          {colors.map((color) => (
            <BrandColor key={color.name} {...color} />
          ))}
        </div>
      </section>

      <section aria-labelledby="brand-artwork">
        <h2 id="brand-artwork">Artwork</h2>
        <p>
          Backgrounds for a post, a slide or a video, 2400 × 1350 px. Put your
          own title on them.
        </p>
        <div className="brand-two">
          {artwork.map(({ file, name }) => (
            <div key={file}>
              <img
                className="brand-art"
                src={`/brand/artwork/${file}.svg`}
                width={2400}
                height={1350}
                loading="lazy"
                alt=""
              />
              <BrandFiles
                name={name}
                files={[
                  { label: "SVG", href: `/brand/artwork/${file}.svg` },
                  { label: "PNG", href: `/brand/artwork/${file}.png` },
                ]}
              />
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="brand-type">
        <h2 id="brand-type">Type</h2>
        <p>
          Geist for words and Geist Mono for code. Both are{" "}
          <a href="https://github.com/vercel/geist-font">
            free and open source
          </a>
          .
        </p>
        <div className="brand-type">
          <p>Geist</p>
          <p>
            ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789
            &amp; @ % + ? !
          </p>
        </div>
        <div className="brand-type brand-type-mono">
          <p>Geist Mono</p>
          <p>
            {"action({ input, handler }) => typed"} 0123456789 {"{ } [ ] < >"}
          </p>
        </div>
      </section>

      <section aria-labelledby="brand-photos">
        <h2 id="brand-photos">Out in the world</h2>
        <p>Concept pictures, not things you can buy.</p>
        <div className="brand-photos">
          {photos.map(({ file, alt }) => (
            <img
              key={file}
              src={`/brand/mockups/${file}.webp`}
              width={1536}
              height={1024}
              loading="lazy"
              alt={alt}
            />
          ))}
        </div>
      </section>
    </main>
  );
}
