// A test's own files: `in` with nothing to provide, and `named` for the `uses` of a service that serves their links.
import { type FileDriver, files } from "../src";
import { type FileIdOptions, idsOf, scoped } from "../src/file-storage";

let names = 0;
export const storage = (driver: FileDriver) => ({
  named: files(`store_${++names}`, { driver }),
  in: (tenant: string, options?: FileIdOptions) =>
    scoped(driver, tenant, idsOf(tenant, options)),
});

export type Storage = ReturnType<typeof storage>;
