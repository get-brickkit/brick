import { brick } from "@brickkit/core";
import "../_brick/services.gen";
import { bookingApp } from "./booking-app";
import { consoleEmail } from "./email";

export default brick(bookingApp(consoleEmail));
