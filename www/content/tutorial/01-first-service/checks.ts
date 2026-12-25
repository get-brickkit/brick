import { check, checks, expect, type Api } from "@/tutorial/checks";

const services = async (api: Api) =>
  ((await api.get("/_brick/services")).body as { services: { name: string }[] })
    .services;

export default checks([
  check("The app answers GET /_health", async (api) => {
    const reply = await api.get("/_health");
    expect(reply).toHaveStatus(200);
    expect((reply.body as { status: string }).status).toBe("ok");
  }),
  check("A service is mounted in src/app.ts", async (api) => {
    expect((await services(api)).length > 0).toBe(
      true,
      "GET /_brick/services lists no service. Did you pass notesService to Brick.App()?",
    );
  }),
  check("The service is named notes", async (api) => {
    expect((await services(api)).map((service) => service.name)).toEqual(
      ["notes"],
      'The service has another name. Open src/notes.ts and call Brick.Service("notes").',
    );
  }),
]);
