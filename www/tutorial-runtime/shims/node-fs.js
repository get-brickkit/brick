import { unsupported } from "./unsupported.js";

export const existsSync = () => false;
export const readdirSync = unsupported("node:fs readdirSync");
export const readFileSync = unsupported("node:fs readFileSync");
export const mkdirSync = unsupported("node:fs mkdirSync");
export default { existsSync, readdirSync, readFileSync, mkdirSync };
