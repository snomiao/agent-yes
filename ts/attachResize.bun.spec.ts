import { describe, expect, it } from "bun:test";
import { createAttachResizeController } from "./attachResize.ts";

describe("createAttachResizeController (bun)", () => {
  it("suppresses stderr resize logs unless verbose is enabled", async () => {
    const stderr: string[] = [];
    const requests: string[] = [];

    const controller = createAttachResizeController({
      pid: 1111,
      winsizePath: "/tmp/ay-bun-winsize/1111",
      daemonBase: "http://127.0.0.1:43123",
      daemonToken: "",
      capViewer: "attach:2222",
      verbose: false,
      getSize: () => ({ cols: 80, rows: 24 }),
      fetchImpl: (async (input: RequestInfo | URL) => {
        requests.push(String(input));
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
      writeStderr: (chunk) => {
        stderr.push(chunk);
        return true;
      },
    });

    controller.logMode();
    await controller.sendResize();
    await controller.sendResize({ heartbeat: true });

    expect(requests).toHaveLength(2);
    expect(stderr).toEqual([]);
  });
});
