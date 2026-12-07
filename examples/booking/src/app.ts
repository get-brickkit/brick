import { brick } from "@brickkit/core";
import "../generated/services.gen";
import { bookingApp } from "./booking-app";
import { consoleEmail } from "./email";

export default brick(bookingApp(consoleEmail));
