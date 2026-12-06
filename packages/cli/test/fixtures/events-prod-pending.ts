import { createEventsApp } from "./events-factory";

const made = createEventsApp("events_prod_pending_service");
export const received = made.received;
export const seedPending = made.seedPending;
export default made.app;
