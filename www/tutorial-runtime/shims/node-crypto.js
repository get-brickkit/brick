import { unsupported } from "./unsupported.js";

// shortcut: sync createHash/createHmac have no WebCrypto equivalent; they sit on file-storage, migration, dashboard, webhook and socket paths a tutorial does not hit.
export const createHash = unsupported("node:crypto createHash");
export const createHmac = unsupported("node:crypto createHmac");
export const timingSafeEqual = unsupported("node:crypto timingSafeEqual");
export const createReadStream = unsupported("node:crypto createReadStream");
export const randomUUID = () => crypto.randomUUID();
export const randomBytes = (n) => {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Object.assign(bytes, {
    toString: (encoding) =>
      encoding === "hex"
        ? [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
        : String(bytes),
  });
};
export default {
  createHash,
  createHmac,
  timingSafeEqual,
  randomUUID,
  randomBytes,
};
