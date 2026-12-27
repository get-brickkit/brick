/** For the tests of this folder: runs one of its scripts, with only the environment given. */
import { join } from "node:path";

export async function runScript(
  name: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    /** Runs the script in place of Bun or Bash. */
    program?: string;
  } = {},
) {
  const script = join(import.meta.dir, name);
  const program =
    options.program ?? (name.endsWith(".sh") ? "bash" : process.execPath);
  const child = Bun.spawn([program, script, ...args], {
    cwd: options.cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, text: out + err };
}
