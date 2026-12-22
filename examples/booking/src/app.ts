import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { bookingApp } from "./booking-app";
import { consoleEmail } from "./email";

export default Brick.App(bookingApp(consoleEmail));
