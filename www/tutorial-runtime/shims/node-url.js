// definition-site.ts calls this at module load with the bundle's http(s) URL.
export const fileURLToPath = (url) => new URL(String(url)).pathname;
export default { fileURLToPath };
