const PREAMBLE = `You are working in my project. Follow this guide step by step. It uses Brick (https://www.brickkit.dev, docs as markdown at https://www.brickkit.dev/llms.txt). After each step run \`bunx brick lint\`, \`bunx tsc --noEmit\` and \`bun test\`, and fix what they report before you move on.`;

/** A blog post as one prompt for a coding agent: instructions, then the post as plain Markdown. */
export function blogPrompt(title: string, markdown: string): string {
  return `${PREAMBLE}\n\n# ${title}\n\n${markdown.trim()}\n`;
}
