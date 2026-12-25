import { exec } from "node:child_process";
import { createServer } from "node:http";
createServer((request, response) => {
  const name = new URL(request.url ?? "/", "http://x").searchParams.get("name");
  exec(`ls ${name}`, (_error, out) => response.end(out));
}).listen(1);
