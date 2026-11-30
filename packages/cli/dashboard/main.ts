import { Router } from "@effect/ui";
import { BrowserHost, BrowserRouter } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { DashboardApi } from "./api";
import { loadExtension, setLoadedExtension } from "./extension";
import { AppRoute, readableHash } from "./routes";
import { Root } from "./root";
import "./sdk-register";
import "./styles.css";

const element = document.getElementById("root");
if (!element) throw new Error("Brick dashboard: missing #root element");

// The extension loads first, so its root and pages are there from the start.
void loadExtension().then((loaded) => {
  setLoadedExtension(loaded);
  const hash = readableHash(location.hash);
  if (hash !== location.hash)
    history.replaceState(null, "", location.pathname + location.search + hash);
  // `layerHash` keeps the address in the fragment: `#/requests/<traceId>`.
  const Main = BrowserHost.mount(Root, Router.props(AppRoute), element).pipe(
    Layer.provide([
      BrowserRouter.layerHash({ routes: AppRoute }),
      DashboardApi.layerHttp.pipe(Layer.provide(FetchHttpClient.layer)),
      FetchHttpClient.layer,
    ]),
  );
  Layer.launch(Main).pipe(Effect.runFork);
});
