---
title: Your first service
description: Define a service, give it to brick(), and see what the app serves.
---

A Brick app is a list of services. A service groups related actions under one name, such as `notes` or `billing`. `brick()` takes the list and returns an app that answers HTTP requests.

`defineService("notes")` creates a service. It has no actions yet, but the app already knows it exists.

Every app also serves routes of its own. `GET /_health` says the app is running. `GET /_brick/services` lists every service and its actions.

## Assignment

1. In `src/notes.ts`, name the service `notes`.
2. In `src/app.ts`, give the service to `brick()`.
3. Select `GET /_brick/services` in the request pane, send it, and find your service in the answer.
