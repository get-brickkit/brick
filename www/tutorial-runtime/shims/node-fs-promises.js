import { unsupported } from "./unsupported.js";

const fs = (name) => unsupported(`node:fs/promises ${name}`);
export const mkdir = fs("mkdir");
export const readFile = fs("readFile");
export const writeFile = fs("writeFile");
export const rm = fs("rm");
export const stat = fs("stat");
export const rename = fs("rename");
export const open = fs("open");
export const lstat = fs("lstat");
export const realpath = fs("realpath");
export const link = fs("link");
