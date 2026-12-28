# Brick brand assets

- `logos/`: the logo (`lockup`), the symbol and the wordmark, each in ink (#171716) and in white, as SVG and PNG.
- `artwork/`: four backgrounds of 2400 × 1350 px, as SVG and PNG.
- `mockups/`: concept pictures of the logo on paper, a laptop and clothes. They are not production artwork.
- `guidelines.html`: a guide to print, with clear space, sizes and rules.
- `logo.svg`, `logo.png`: the symbol in ink on a square canvas, at the address that older links use.
- `brand-kit.zip`: all of the above.

`bun run brand:generate` in `www` draws `logos/` and `artwork/`, makes the WebP photos that the `/brand` page shows, and packs the kit. It needs ImageMagick and `zip`.

## Usage

Keep the symbol's proportions, direction, joins and open spaces. Leave at least a quarter of the symbol's width clear on every side, and keep the symbol at least 24 px wide. Use one color: ink on paper (#f5f5f3), or white on black (#0c0c0d). Don't stretch or turn it, and don't add outlines, gradients or shadows.
