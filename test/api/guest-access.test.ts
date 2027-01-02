import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { ROLES } from "@/constants/authorization.constants";
import {
  DEFAULT_GUEST_PAGE_ACCESS,
  guestMayAccess,
  isGuestOnly,
  normalizeGuestPageAccess,
} from "@/constants/guest-access.constants";
import { GuestAccessService } from "@/services/farm/guest-access.service";
import type TestAgent from "supertest/lib/agent";
import type { Test } from "supertest";
import type { AwilixContainer } from "awilix";

const api = AppConstants.apiRoute;

describe("guestMayAccess", () => {
  it("opens Live's reads to guests by default, and nothing else", () => {
    const access = DEFAULT_GUEST_PAGE_ACCESS;
    expect(guestMayAccess(access, "GET", `${api}/farm/live`)).toBe(true);
    expect(guestMayAccess(access, "GET", `${api}/farm/live/3/thumbnail`)).toBe(true);
    expect(guestMayAccess(access, "GET", `${api}/print-queue`)).toBe(true);
    expect(guestMayAccess(access, "GET", `${api}/integrations/heartfelt/next-prints`)).toBe(true);
    expect(guestMayAccess(access, "GET", `${api}/printer`)).toBe(true);
    // Live's actions need "use"
    expect(guestMayAccess(access, "POST", `${api}/printer/3/job/pause`)).toBe(false);
    expect(guestMayAccess(access, "PUT", `${api}/farm/live/power-loss-resume`)).toBe(false);
    expect(guestMayAccess(access, "GET", `${api}/integrations/heartfelt/units/hc_1-1/file`)).toBe(false);
    // Other pages and anything unlisted
    expect(guestMayAccess(access, "GET", `${api}/farm/orders`)).toBe(false);
    expect(guestMayAccess(access, "GET", `${api}/printer/3/login-details`)).toBe(false);
    expect(guestMayAccess(access, "DELETE", `${api}/printer/3`)).toBe(false);
    expect(guestMayAccess(access, "GET", `${api}/print-queue/3`)).toBe(false);
  });

  it("opens a page's actions at use, and only that page's", () => {
    const access = normalizeGuestPageAccess({ live: "use", orders: "view" });
    expect(guestMayAccess(access, "POST", `${api}/printer/3/job/pause`)).toBe(true);
    expect(guestMayAccess(access, "POST", `${api}/integrations/heartfelt/units/hc_1-1/sent-to`)).toBe(true);
    expect(guestMayAccess(access, "GET", `${api}/farm/orders`)).toBe(true);
    expect(guestMayAccess(access, "POST", `${api}/farm/orders`)).toBe(false);
    expect(guestMayAccess(access, "POST", `${api}/printer`)).toBe(false);
  });

  it("closes Live when set to none", () => {
    const access = normalizeGuestPageAccess({ live: "none" });
    expect(guestMayAccess(access, "GET", `${api}/farm/live`)).toBe(false);
    expect(guestMayAccess(access, "GET", `${api}/printer`)).toBe(false);
  });

  it("normalizes unknown pages and levels away", () => {
    expect(normalizeGuestPageAccess({ live: "admin", bogus: "use", files: "use" })).toEqual({
      ...DEFAULT_GUEST_PAGE_ACCESS,
      files: "use",
    });
  });

  it("treats a user with a staff role as not a guest", () => {
    expect(isGuestOnly([ROLES.GUEST])).toBe(true);
    expect(isGuestOnly([ROLES.GUEST, ROLES.OPERATOR])).toBe(false);
    expect(isGuestOnly([])).toBe(false);
  });
});

describe("guest access over HTTP", () => {
  let request: TestAgent<Test>;
  let container: AwilixContainer;

  beforeAll(async () => {
    ({ request, container } = await setupTestApp());
    // Without login every request carries the no-login default role: make that GUEST
    const roleService = container.resolve(DITokens.roleService);
    roleService.appDefaultRoleNoLogin = ROLES.GUEST;
  });

  afterAll(() => {
    container.resolve(DITokens.roleService).appDefaultRoleNoLogin = ROLES.ADMIN;
  });

  it("lets a guest open Live but not change it", async () => {
    await container.resolve<GuestAccessService>(DITokens.guestAccessService).setPageAccess({ live: "view" });
    expect((await request.get(`${api}/farm/live`)).status).toBe(200);
    for (const path of ["patterns", "week", "round", "day", "filament", "ahead", "what-if"]) {
      expect((await request.get(`${api}/farm/live/${path}`)).status).toBe(403);
    }
    expect((await request.get(`${api}/farm/repairs`)).status).toBe(403);
    for (const path of ["assembly", "units/ORD-0040-1/checklist"]) {
      expect((await request.get(`${api}/integrations/heartfelt/${path}`)).status).toBe(403);
    }
    expect((await request.get(`${api}/print-queue?page=1&pageSize=50`)).status).toBe(200);
    expect((await request.get(`${api}/printer`)).status).toBe(200);
    expect((await request.put(`${api}/farm/live/power-loss-resume`).send({ enabled: true })).status).toBe(403);
    expect((await request.get(`${api}/farm/orders`)).status).toBe(403);
  });

  it("follows the admin's page levels", async () => {
    await container
      .resolve<GuestAccessService>(DITokens.guestAccessService)
      .setPageAccess({ live: "use", orders: "view" });
    const res = await request.get(`${api}/guest-access`);
    expect(res.status).toBe(200);
    expect(res.body.pages).toMatchObject({ live: "use", orders: "view", files: "none" });
    expect((await request.put(`${api}/farm/live/power-loss-resume`).send({ enabled: false })).status).toBe(200);
    expect((await request.get(`${api}/farm/orders`)).status).toBe(200);
    // Admin-only, whatever the levels
    expect((await request.put(`${api}/guest-access`).send({ pages: { files: "use" } })).status).toBe(403);
    expect((await request.get(`${api}/settings/sensitive`)).status).toBe(403);
  });
});
