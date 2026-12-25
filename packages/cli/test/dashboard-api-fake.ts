import { Effect, Layer } from "effect";
import { DashboardApi, type DashboardApiShape } from "../dashboard/api";

/** A DashboardApi that answers only what a test names; asking for anything else is a defect. */
export const fakeApi = (answers: Partial<DashboardApiShape>) =>
  Layer.succeed(
    DashboardApi,
    new Proxy(answers as DashboardApiShape, {
      get: (target, name) =>
        name in target
          ? target[name as keyof DashboardApiShape]
          : Effect.die(`The test did not expect DashboardApi.${String(name)}`),
    }),
  );
