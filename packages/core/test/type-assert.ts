/** Whether two types are identical: `any` equals only `any`, and `readonly` counts. */
export type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export const assert = <_T extends true>() => {};
