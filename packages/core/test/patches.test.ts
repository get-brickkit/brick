import { patchFixture, patchSuite } from "./patches-suite";

patchSuite("sqlite", () => patchFixture("sqlite"), []);
