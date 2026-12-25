import { createEventsApp } from "./events-factory";

const made = createEventsApp("events_dev_http_service");
export const received = made.received;
export default made.app;
