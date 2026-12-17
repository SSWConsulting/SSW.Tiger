const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

const {
  CONFIG,
  sendViaLogicApp,
  validateRequiredConfig,
} = require("./sendNotification");

describe("sendNotification config validation", () => {
  it("rejects password-protected completed notifications without a password", () => {
    assert.throws(
      () =>
        validateRequiredConfig({
          logicAppUrl: "https://example.test/logic-app",
          dashboardUrl: "https://dashboards-test.sswtiger.com/crm/meeting/",
          notificationType: "completed",
          passwordProtected: true,
          dashboardPassword: "",
        }),
      /DASHBOARD_PASSWORD/,
    );
  });

  it("rejects password-protected completed notifications with whitespace password", () => {
    assert.throws(
      () =>
        validateRequiredConfig({
          logicAppUrl: "https://example.test/logic-app",
          dashboardUrl: "https://dashboards-test.sswtiger.com/crm/meeting/",
          notificationType: "completed",
          passwordProtected: true,
          dashboardPassword: "   ",
        }),
      /DASHBOARD_PASSWORD/,
    );
  });

  it("allows public completed notifications without a password", () => {
    assert.doesNotThrow(() =>
      validateRequiredConfig({
        logicAppUrl: "https://example.test/logic-app",
        dashboardUrl: "https://dashboards-test.sswtiger.com/crm/meeting/",
        notificationType: "completed",
        passwordProtected: false,
        dashboardPassword: "",
      }),
    );
  });
});

describe("Teams notification recipients", () => {
  const tenantId = "ac2f7c34-b935-48e9-abdc-11e5d4fcb2b0";
  const id = (number) => `018f0000-0000-0000-0000-${String(number).padStart(12, "0")}`;
  const accounts = {
    [id(1)]: { userPrincipalName: "staff@SSW.COM.AU" },
    [id(2)]: { mail: "staff@ssw.fr", userPrincipalName: "staff@ssw.onmicrosoft.com" },
    [id(3)]: { mail: "external@example.com" },
    [id(4)]: { mail: "guest@ssw.fr", userType: "Guest" },
    [id(5)]: { mail: "inactive@ssw.fr", accountEnabled: false },
    [id(6)]: { mail: "fake@ssw.fr.example.com" },
  };

  function configure(t, { failingId, failures = Infinity } = {}) {
    const originalTenant = process.env.GRAPH_TENANT_ID;
    const { CONFIG: graphConfig } = require("./downloadTranscript");
    const originalGraphTenant = graphConfig.graphTenantId;
    const originalConfig = { ...CONFIG };
    process.env.GRAPH_TENANT_ID = tenantId;
    graphConfig.graphTenantId = tenantId;
    CONFIG.logicAppUrl = "https://example.test/logic-app";
    const sent = [];
    const lookedUp = [];
    t.after(() => {
      if (originalTenant === undefined) delete process.env.GRAPH_TENANT_ID;
      else process.env.GRAPH_TENANT_ID = originalTenant;
      graphConfig.graphTenantId = originalGraphTenant;
      Object.assign(CONFIG, originalConfig);
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url.endsWith("/oauth2/v2.0/token")) {
        return Response.json({ access_token: "test-only" });
      }
      if (url === CONFIG.logicAppUrl) {
        sent.push(JSON.parse(options.body));
        return new Response(null, { status: 202 });
      }
      const userId = new URL(url).pathname.split("/").at(-1);
      lookedUp.push(userId);
      if (userId === failingId && failures-- > 0) return new Response(null, { status: 429 });
      return accounts[userId]
        ? Response.json({ id: userId, userType: "Member", accountEnabled: true, ...accounts[userId] })
        : new Response(null, { status: 404 });
    });
    return { sent, lookedUp };
  }

  it("sends only to verified Australian and French staff for every processing card", async (t) => {
    const { sent, lookedUp } = configure(t);
    const participants = [
      ...[1, 2, 3, 4, 5, 6, 7, 2].map((number) => ({ userId: id(number) })),
      { userId: "anonymous-ava" },
      { userId: id(8), userIdentityType: "anonymousGuest" },
    ];
    for (const type of ["started", "completed", "failed", "cancelled", "skipped"]) {
      CONFIG.notificationType = type;
      await sendViaLogicApp(participants);
    }
    assert.equal(sent.length, 5);
    for (const payload of sent) {
      assert.deepEqual(payload.participants, [{ userId: id(1) }, { userId: id(2) }]);
    }
    assert.ok(!lookedUp.includes("anonymous-ava"));
    assert.ok(!lookedUp.includes(id(8)));
  });

  it("does not post when no recipient can be verified", async (t) => {
    const { sent } = configure(t, { failingId: id(9) });
    CONFIG.notificationType = "completed";
    assert.deepEqual(await sendViaLogicApp([{ userId: id(7) }]), {
      success: true, recipientCount: 0, skipped: true,
    });
    await assert.rejects(
      sendViaLogicApp([{ userId: id(9) }]),
      /Graph HTTP 429/,
    );
    CONFIG.passwordProtected = true;
    CONFIG.dashboardPassword = "test-password";
    await assert.rejects(sendViaLogicApp([{ userId: id(7) }]), /no verified SSW recipients/);
    assert.deepEqual(sent, []);
  });

  it("sends the protected completion card to verified staff when another lookup fails", async (t) => {
    const { sent, lookedUp } = configure(t, { failingId: id(9) });
    CONFIG.notificationType = "completed";
    CONFIG.passwordProtected = true;
    CONFIG.dashboardPassword = "test-password";

    assert.deepEqual(await sendViaLogicApp([{ userId: id(1) }, { userId: id(9) }]), {
      success: true, recipientCount: 1,
    });
    assert.equal(lookedUp.filter((userId) => userId === id(9)).length, 3);
    assert.deepEqual(sent.map(({ participants }) => participants), [[{ userId: id(1) }]]);
    assert.equal(sent[0].dashboardPassword, "test-password");
  });

  it("retries a throttled Graph lookup before notifying everyone", async (t) => {
    const { sent } = configure(t, { failingId: id(2), failures: 1 });
    CONFIG.notificationType = "completed";
    await sendViaLogicApp([{ userId: id(1) }, { userId: id(2) }]);
    assert.deepEqual(sent[0].participants, [{ userId: id(1) }, { userId: id(2) }]);
  });
});
