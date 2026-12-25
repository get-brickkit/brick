/**
 * Umami events. The script is added in `src/routes/__root.tsx`, and its
 * `data-domains` limits tracking to production, so elsewhere this does nothing.
 */

export type UmamiEventData = Record<string, string | number>;

declare global {
  interface Window {
    umami?: {
      track: (event: string, data?: UmamiEventData) => void;
    };
  }
}

export function trackEvent(event: string, data?: UmamiEventData): void {
  window.umami?.track(event, data);
}
