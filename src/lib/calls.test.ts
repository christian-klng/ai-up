import { describe, expect, it } from "vitest";
import { CALL_TITLE_MAX, callAccess, callPermissions, defaultCallTitle, isPrivateCall, normalizeCallTitle, statusAfterCall } from "./calls";

const base = { isCreator: false, invited: false, role: "member" as const, membershipStatus: "active" as const };

describe("callAccess", () => {
  it("gives the creator the host role", () => {
    expect(callAccess({ ...base, isCreator: true })).toBe("host");
    expect(callAccess({ ...base, isCreator: true, role: "admin" })).toBe("host");
  });

  it("lets invited members in as participants", () => {
    expect(callAccess({ ...base, invited: true })).toBe("participant");
  });

  it("lets admins see every call, invited or not", () => {
    expect(callAccess({ ...base, role: "admin" })).toBe("admin");
    expect(callAccess({ ...base, role: "admin", invited: true })).toBe("admin");
  });

  it("keeps other members out", () => {
    expect(callAccess(base)).toBe("none");
  });

  it("counts only an active membership – even for the creator", () => {
    expect(callAccess({ ...base, invited: true, membershipStatus: "suspended" })).toBe("none");
    expect(callAccess({ ...base, isCreator: true, membershipStatus: "suspended" })).toBe("none");
    expect(callAccess({ ...base, role: "admin", membershipStatus: "pending" })).toBe("none");
    expect(callAccess({ ...base, invited: true, role: null, membershipStatus: null })).toBe("none");
  });
});

describe("callPermissions", () => {
  it("lets the host do everything but the link unless they are an admin", () => {
    const p = callPermissions("host", "member");
    expect(p).toMatchObject({ view: true, join: true, end: true, rename: true, invite: true, reopen: true, delete: true, hide: false, manageLink: false });
    expect(callPermissions("host", "admin").manageLink).toBe(true);
  });

  it("lets admins moderate, not manage", () => {
    expect(callPermissions("admin", "admin")).toMatchObject({ view: true, join: true, end: true, rename: false, invite: false, delete: false, manageLink: false, hide: false });
  });

  it("lets participants join and hide, nothing else", () => {
    expect(callPermissions("participant", "member")).toMatchObject({ view: true, join: true, end: false, rename: false, invite: false, delete: false, hide: true, manageLink: false });
  });

  it("allows nothing without access", () => {
    expect(Object.values(callPermissions("none", "admin")).some(Boolean)).toBe(false);
  });
});

describe("titles", () => {
  it("names the creator", () => {
    expect(defaultCallTitle("Ada", "de")).toBe("Call von Ada");
    expect(defaultCallTitle("Ada", "en")).toBe("Call with Ada");
  });

  it("flattens and cuts long titles", () => {
    expect(normalizeCallTitle("  Zwei\n\nZeilen  ")).toBe("Zwei Zeilen");
    const long = normalizeCallTitle("x".repeat(300));
    expect(long.length).toBe(CALL_TITLE_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("statusAfterCall", () => {
  it("ends private calls and dated meetings, reopens open rooms", () => {
    expect(isPrivateCall({ spaceId: null })).toBe(true);
    expect(statusAfterCall({ spaceId: null, startsAt: null })).toBe("ended");
    expect(statusAfterCall({ spaceId: "s", startsAt: new Date() })).toBe("ended");
    expect(statusAfterCall({ spaceId: "s", startsAt: null })).toBe("scheduled");
  });
});
