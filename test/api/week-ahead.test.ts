import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import type { LiveStatusService } from "@/services/farm/live-status.service";

// Made-up printer only
describe("week ahead and what-if", () => {
  const api = `${AppConstants.apiRoute}/farm/live`;

  it("answers from the farm's own state", async () => {
    const { request, container } = await setupTestApp(true);
    const live = container.resolve<LiveStatusService>(DITokens.liveStatusService);
    vi.spyOn(live, "listLive").mockResolvedValue([
      { printerId: 1, name: "P1", enabled: true, online: true, state: "idle", remainingSeconds: null, filaments: [] },
    ] as never);
    const { body } = await request.get(`${api}/ahead`).expect(200);
    expect(body).toMatchObject({ unitsWithoutPrinter: 0, models: [{ working: 1, out: [], units: 0 }] });
    const answer = await request.get(`${api}/what-if?printerId=1&days=2&finishPrint=true`).expect(200);
    expect(answer.body).toMatchObject({ name: "P1", days: 2, finishPrint: true, late: [], rescued: [] });
    await request.get(`${api}/what-if?printerId=9&days=2`).expect(404);
    await request.get(`${api}/what-if?printerId=1&days=0`).expect(400);
  });
});
