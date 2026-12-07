/** Lines above this marker in a code block are hidden setup: checked, never shown. */
export const CUT = "// ---cut---";

export function splitSetup(code: string): { setup: string; shown: string } {
  const lines = code.split("\n");
  const cut = lines.findIndex((line) => line.trim() === CUT);
  if (cut < 0) return { setup: "", shown: code };
  return {
    setup: lines.slice(0, cut).join("\n"),
    shown: lines.slice(cut + 1).join("\n"),
  };
}
