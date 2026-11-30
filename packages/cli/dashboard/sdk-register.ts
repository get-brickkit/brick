/*
 * Defines the UI SDK elements the dashboard and its extensions use. `main.ts`
 * imports this once; the bindings (`sdk-elements.ts`) and the base components
 * built on them (`sdk.ts`) only name the tags. An element is defined once per
 * page, which is why an extension imports `@ui-sdk/web/...` from the page's
 * import map instead of bundling its own copy.
 */
import "@ui-sdk/web/button";
import "@ui-sdk/web/checkbox";
import "@ui-sdk/web/dialog";
import "@ui-sdk/web/drawer";
import "@ui-sdk/web/input";
import "@ui-sdk/web/menu";
import "@ui-sdk/web/popover";
import "@ui-sdk/web/scroll-area";
import "@ui-sdk/web/segmented-control";
import "@ui-sdk/web/select";
import "@ui-sdk/web/separator";
import "@ui-sdk/web/switch";
import "@ui-sdk/web/tabs";
import "@ui-sdk/web/textarea";
import "@ui-sdk/web/toast";
import "@ui-sdk/web/toggle";
import "@ui-sdk/web/tooltip";
import "@ui-sdk/web/waterfall";
