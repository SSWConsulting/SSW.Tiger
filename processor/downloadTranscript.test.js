const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it, beforeEach, afterEach } = require("node:test");

const {
  fetchTranscriptMetadata,
  fetchActualParticipantsFromChat,
  downloadTranscriptContent,
  resolveMeetingSubject,
  parseSubject,
  CONFIG,
} = require("./downloadTranscript");

// The retry backoff calls global setTimeout with real multi-second delays.
// Tests enable node:test mock timers and pump the event loop, advancing
// mocked time between macrotask turns until the promise under test settles.
// Bounded so a stuck SUT fails the test instead of hanging the suite.
function pumpUntilSettled(t, promise, maxTurns = 500) {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return (async () => {
    for (let turn = 0; turn < maxTurns && !settled; turn++) {
      // setImmediate is not mocked, so this yields a real macrotask turn.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(300_000);
    }
    if (!settled) {
      throw new Error(`Promise did not settle within ${maxTurns} pump turns`);
    }
    return promise;
  })();
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

// Timestamps relative to now so the 72h recovery recency window behaves the
// same whenever the suite runs.
function hoursAgo(h) {
  return new Date(Date.now() - h * 60 * 60 * 1000).toISOString();
}

describe("Graph participant lookup (#173)", () => {
  const transcriptDate = "2026-12-15T05:10:00Z";
  const endpoint = "https://graph.microsoft.com/v1.0/chats/19%3Athread%40thread.skype/messages";
  const nextPage = endpoint + "?$skiptoken=next";
  const event = (type, time, details) => ({
    createdDateTime: `2026-12-15T${time}Z`,
    lastModifiedDateTime: `2026-12-15T${time}Z`,
    eventDetail: { "@odata.type": `#microsoft.graph.${type}EventMessageDetail`, ...details },
  });

  const started = event("callStarted", "05:00:00", {
    callId: "call-1",
    initiator: { user: { id: "host" } },
  });
  const ended = event("callEnded", "06:00:00", { callId: "call-1" });
  const older = event("membersLeft", "04:55:00", { members: [{ id: "unrelated-older" }] });
  const guestJoined = event("membersJoined", "05:30:00", {
    members: [{ id: "guest", userIdentityType: "anonymousGuest" }],
  });

  it("follows Graph pagination until it has covered the target call", async (t) => {
    const fetchMock = t.mock.method(global, "fetch", async (url) => {
      if (url === nextPage) {
        return jsonResponse(200, {
          value: [started, older],
          "@odata.nextLink": endpoint + "?$skiptoken=older",
        });
      }
      return jsonResponse(200, {
        value: [
          event("callStarted", "07:00:00", { callId: "later" }),
          event("membersJoined", "06:10:00", { members: [{ id: "unrelated-later" }] }),
          ended,
          event("membersJoined", "05:30:00", { members: [{ id: "attendee" }] }),
          event("callRecording", "05:20:00", { callId: "call-1" }),
        ],
        "@odata.nextLink": nextPage,
      });
    });

    const result = await fetchActualParticipantsFromChat(
      "token", "19:thread@thread.skype", "call-1", transcriptDate, "2026-12-15T05:25:00Z",
    );
    assert.deepEqual(result.participants.map(({ userId }) => userId), ["attendee", "host"]);
    assert.equal(result.callStartTime.toISOString(), "2026-12-15T05:00:00.000Z");
    assert.equal(result.callEndTime.toISOString(), "2026-12-15T06:00:00.000Z");
    const urls = fetchMock.mock.calls.map(({ arguments: [url] }) => url);
    assert.equal(urls.length, 2);
    assert.equal(urls[1], nextPage);
  });

  it("retries the same page and narrows the time filter after a repeated groupId error", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fetchMock = t.mock.method(global, "fetch", async (url) => {
      const filter = new URL(url).searchParams.get("$filter");
      if (filter.endsWith("04:10:00.000Z")) {
        return jsonResponse(200, { value: [ended, started] });
      }
      return jsonResponse(400, "Group Id must be in GUID format");
    });

    const result = await pumpUntilSettled(t, fetchActualParticipantsFromChat("token", "19:thread@thread.skype", "call-1", transcriptDate));
    assert.deepEqual(result.participants.map(({ userId }) => userId), ["host"]);
    const urls = fetchMock.mock.calls.map(({ arguments: [url] }) => url);
    assert.equal(urls.length, 3);
    assert.equal(urls[0], urls[1]);
    assert.equal(new URL(urls[0]).searchParams.get("$filter"), "lastModifiedDateTime gt 2026-12-14T23:10:00.000Z");
  });

  it("reports failure after both time ranges fail twice", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fetchMock = t.mock.method(global, "fetch", async () =>
      jsonResponse(400, "Group Id must be in GUID format"));

    const result = await pumpUntilSettled(t, fetchActualParticipantsFromChat("token", "19:thread@thread.skype", "call-1", transcriptDate));
    assert.deepEqual(result, { participants: [], lookupFailed: true });
    assert.equal(fetchMock.mock.callCount(), 4);
  });

  it("uses matching call IDs when the target call start is missing", async (t) => {
    t.mock.method(global, "fetch", async () => jsonResponse(200, {
      value: [
        ended,
        guestJoined,
        event("callStarted", "05:00:00", { callId: "different-call" }),
        event("callRecording", "05:30:00", { callId: "call-1", initiator: { user: { id: "only-recording-user" } } }),
      ],
    }));

    const result = await fetchActualParticipantsFromChat("token", "19:thread@thread.skype", "call-1", transcriptDate);
    assert.deepEqual(result.participants.map(({ userId }) => userId), ["only-recording-user"]);
    assert.equal(result.lookupFailed, true);
  });

  it("uses the last recording event for the target call when the call end is missing", async (t) => {
    t.mock.method(global, "fetch", async () => jsonResponse(200, {
      value: [
        event("callRecording", "05:50:00", { callId: "different-call" }),
        event("membersLeft", "05:40:00", { members: [{ id: "staff" }] }),
        guestJoined,
        event("callRecording", "05:20:00", { callId: "call-1", callRecordingStatus: "ended" }),
        event("membersJoined", "05:15:00", { members: [{ id: "joined-before-stop" }] }),
        event("callRecording", "05:10:00", { callId: "call-1", callRecordingStatus: "started" }),
        event("membersLeft", "05:05:00", { members: [{ id: "left-before-stop" }] }),
        started,
        older,
      ],
    }));

    const result = await fetchActualParticipantsFromChat("token", "19:thread@thread.skype", "call-1", transcriptDate);
    assert.deepEqual(result.participants.map(({ userId }) => userId).sort(), [
      "host", "joined-before-stop", "left-before-stop",
    ]);
    assert.equal(result.lookupFailed, true);
  });

  it("keeps attendance when the start and recording are found across partial lookups", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(global, "fetch", async (url) => {
      const filter = new URL(url).searchParams.get("$filter");
      if (filter?.endsWith("23:10:00.000Z")) {
        return jsonResponse(200, {
          value: [guestJoined, event("membersJoined", "05:15:00", { members: [{ id: "attendee" }] }), started],
          "@odata.nextLink": nextPage,
        });
      }
      if (filter?.endsWith("04:10:00.000Z")) {
        return jsonResponse(200, {
          value: [event("callRecording", "05:20:00", { callId: "call-1" })],
          "@odata.nextLink": nextPage,
        });
      }
      return jsonResponse(400, "Group Id must be in GUID format");
    });

    const result = await pumpUntilSettled(t, fetchActualParticipantsFromChat("token", "19:thread@thread.skype", "call-1", transcriptDate));
    assert.deepEqual(result.participants.map(({ userId }) => userId).sort(), ["attendee", "host"]);
    assert.equal(result.lookupFailed, true);
  });
});

describe("transcript fetch retry and recovery (#153)", () => {
  const originalFetch = global.fetch;
  const originalConfig = {
    userId: CONFIG.userId,
    meetingId: CONFIG.meetingId,
    transcriptId: CONFIG.transcriptId,
  };

  beforeEach(() => {
    CONFIG.userId = "user-1";
    CONFIG.meetingId = "meeting-1";
    CONFIG.transcriptId = "transcript-1";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    Object.assign(CONFIG, originalConfig);
  });

  // URL helpers: the notified-ID metadata GET, the first list page, and a
  // continuation page. The continuation URL deliberately does NOT end in
  // "transcripts" so the matchers stay unambiguous.
  const isMetadataGet = (url) => /transcripts\/transcript-1$/.test(url);
  const isListGet = (url) => /transcripts$/.test(url);
  const isListPage2 = (url) => /skiptoken=page2$/.test(url);

  it("retries transcript metadata on 404 and succeeds once Graph catches up", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = [];
    global.fetch = async (url) => {
      calls.push(url);
      return calls.length === 1
        ? jsonResponse(404, { error: { code: "NotFound" } })
        : jsonResponse(200, { id: "transcript-1", createdDateTime: hoursAgo(1) });
    };

    const meta = await pumpUntilSettled(t, fetchTranscriptMetadata("token"));

    assert.equal(meta.id, "transcript-1");
    assert.equal(calls.length, 2);
    assert.ok(isMetadataGet(calls[0]));
  });

  it("recovers via the transcript list when the notified ID persistently 404s", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let metadataCalls = 0;
    global.fetch = async (url) => {
      if (isMetadataGet(url)) {
        metadataCalls++;
        return jsonResponse(404, { error: { code: "NotFound" } });
      }
      if (isListGet(url)) {
        // Notified ID is absent; two recent alternatives exist.
        return jsonResponse(200, {
          value: [
            { id: "older", createdDateTime: hoursAgo(3) },
            { id: "newest", createdDateTime: hoursAgo(1) },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await pumpUntilSettled(t, fetchTranscriptMetadata("token"));

    assert.equal(metadataCalls, 8); // all attempts exhausted before recovery
    assert.equal(meta.id, "newest");
    assert.equal(CONFIG.transcriptId, "newest"); // content download now uses it
  });

  it("recovers even when a trailing 5xx follows a run of 404s", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let metadataCalls = 0;
    global.fetch = async (url) => {
      if (isMetadataGet(url)) {
        metadataCalls++;
        // 404s with a 503 on the final attempt — the 404 signature must
        // still trigger recovery.
        return metadataCalls === 8
          ? jsonResponse(503, { error: { code: "ServiceUnavailable" } })
          : jsonResponse(404, { error: { code: "NotFound" } });
      }
      if (isListGet(url)) {
        return jsonResponse(200, {
          value: [{ id: "recovered", createdDateTime: hoursAgo(1) }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await pumpUntilSettled(t, fetchTranscriptMetadata("token"));

    assert.equal(meta.id, "recovered");
  });

  it("follows @odata.nextLink pagination when recovering from the list", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    global.fetch = async (url) => {
      if (isMetadataGet(url)) {
        return jsonResponse(404, { error: { code: "NotFound" } });
      }
      if (isListPage2(url)) {
        return jsonResponse(200, {
          value: [{ id: "page2-newest", createdDateTime: hoursAgo(1) }],
        });
      }
      if (isListGet(url)) {
        return jsonResponse(200, {
          value: [{ id: "page1-older", createdDateTime: hoursAgo(5) }],
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/meeting-1/transcripts?skiptoken=page2",
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const meta = await pumpUntilSettled(t, fetchTranscriptMetadata("token"));

    assert.equal(meta.id, "page2-newest");
  });

  it("does not substitute when the notified ID exists in the list", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    global.fetch = async (url) => {
      if (isMetadataGet(url)) {
        return jsonResponse(404, { error: { code: "NotFound" } });
      }
      if (isListGet(url)) {
        // The notified ID is listed (GET-by-id is just lagging) alongside an
        // older transcript. Substituting the older one would process the
        // wrong recording — recovery must decline and rethrow the 404.
        return jsonResponse(200, {
          value: [
            { id: "older-other", createdDateTime: hoursAgo(4) },
            { id: "transcript-1", createdDateTime: hoursAgo(1) },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      pumpUntilSettled(t, fetchTranscriptMetadata("token")),
      /Failed to fetch transcript metadata: 404/,
    );
    assert.equal(CONFIG.transcriptId, "transcript-1"); // unchanged
  });

  it("does not substitute a stale transcript from a previous occurrence", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    global.fetch = async (url) => {
      if (isMetadataGet(url)) {
        return jsonResponse(404, { error: { code: "NotFound" } });
      }
      if (isListGet(url)) {
        // Recurring meeting: only last week's transcript is listed. It is
        // outside the recency window and must not be "recovered".
        return jsonResponse(200, {
          value: [{ id: "last-week", createdDateTime: hoursAgo(7 * 24) }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      pumpUntilSettled(t, fetchTranscriptMetadata("token")),
      /Failed to fetch transcript metadata: 404/,
    );
    assert.equal(CONFIG.transcriptId, "transcript-1"); // unchanged
  });

  it("throws the original error when the recovery list is empty", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    global.fetch = async (url) =>
      isListGet(url)
        ? jsonResponse(200, { value: [] })
        : jsonResponse(404, { error: { code: "NotFound" } });

    await assert.rejects(
      pumpUntilSettled(t, fetchTranscriptMetadata("token")),
      /Failed to fetch transcript metadata: 404/,
    );
  });

  it("does not retry metadata on non-transient errors like 403", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return jsonResponse(403, { error: { code: "Forbidden" } });
    };

    await assert.rejects(
      pumpUntilSettled(t, fetchTranscriptMetadata("token")),
      /403/,
    );
    assert.equal(calls, 1);
  });

  it("retries transcript content on 404 and returns the VTT once available", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const seenUrls = [];
    global.fetch = async (url) => {
      calls++;
      seenUrls.push(url);
      return calls === 1
        ? jsonResponse(404, { error: { code: "NotFound" } })
        : jsonResponse(200, "WEBVTT\n\n00:00.000 --> 00:01.000\nhello");
    };

    const content = await pumpUntilSettled(t, downloadTranscriptContent("token"));

    assert.equal(calls, 2);
    assert.match(content, /^WEBVTT/);
    // Content URL is built from CONFIG.transcriptId at call time, so a
    // recovery that mutated it is honoured here.
    assert.match(seenUrls[0], /transcripts\/transcript-1\/content/);
  });
});

describe("resolveMeetingSubject (organizer disabled)", () => {
  const originalFetch = global.fetch;
  const originalMeetingId = CONFIG.meetingId;
  const originalSubjectOverride = CONFIG.subjectOverride;
  const SERIES_ID = "series-1";
  const SUBJECT = "🏃‍♂️ SSW Design - Sprint Review, Retro, Planning";
  // What Graph serves by ID once the organizer is disabled: no subject
  const subjectless = (threadId) => ({ id: SERIES_ID, subject: null, chatInfo: { threadId } });

  let chatCalls;
  let priorLookups;
  const chatReturns = (status, body) => {
    global.fetch = async (url) => {
      chatCalls.push(url);
      return jsonResponse(status, body);
    };
  };
  const priorRun = (result) => async (onlineMeetingId) => {
    priorLookups.push(onlineMeetingId);
    if (result instanceof Error) throw result;
    return result;
  };

  beforeEach(() => {
    CONFIG.meetingId = SERIES_ID;
    CONFIG.subjectOverride = "";
    chatCalls = [];
    priorLookups = [];
    chatReturns(500, "chat should not be read");
  });

  afterEach(() => {
    global.fetch = originalFetch;
    CONFIG.meetingId = originalMeetingId;
    CONFIG.subjectOverride = originalSubjectOverride;
  });

  it("keeps Graph's subject without looking anywhere else", async () => {
    const result = await resolveMeetingSubject(
      "token",
      { id: SERIES_ID, subject: SUBJECT, chatInfo: { threadId: "19:meeting_x@thread.v2" } },
      { findPriorSubject: priorRun({ subject: "something else" }) },
    );

    assert.deepEqual(result, { subject: SUBJECT, source: "graph" });
    assert.deepEqual(priorLookups, []);
    assert.deepEqual(chatCalls, []);
  });

  it("prefers Graph's subject over a manual one", async () => {
    CONFIG.subjectOverride = "Something typed by hand";

    const result = await resolveMeetingSubject(
      "token",
      { id: SERIES_ID, subject: SUBJECT, chatInfo: { threadId: "19:meeting_x@thread.v2" } },
      { findPriorSubject: priorRun(null) },
    );

    assert.deepEqual(result, { subject: SUBJECT, source: "graph" });
  });

  it("uses the manual subject before an earlier run or the chat topic", async () => {
    CONFIG.subjectOverride = SUBJECT;
    chatReturns(200, { chatType: "meeting", topic: "Chat topic" });

    const result = await resolveMeetingSubject("token", subjectless("19:meeting_abc@thread.v2"), {
      findPriorSubject: priorRun({ subject: "Earlier run", projectName: "earlier", meetingId: "2026-11-06-103000" }),
    });

    assert.deepEqual(result, { subject: SUBJECT, source: "manual" });
    assert.deepEqual(priorLookups, []);
    assert.deepEqual(chatCalls, []);
    assert.equal(parseSubject(result.subject).projectSlug, "ssw-design");
  });

  it("recovers the subject from an earlier run of the same series", async () => {
    const result = await resolveMeetingSubject(
      "token",
      subjectless("19:881bf4b4ec6d41a1aeebf5b2d174fa44@thread.skype"),
      {
        findPriorSubject: priorRun({
          subject: SUBJECT,
          projectName: "ssw-design",
          meetingId: "2026-11-06-103000",
        }),
      },
    );

    assert.deepEqual(result, { subject: SUBJECT, source: "priorRun" });
    assert.deepEqual(priorLookups, [SERIES_ID]);
    assert.deepEqual(chatCalls, []);
    assert.equal(parseSubject(result.subject).projectSlug, "ssw-design");
  });

  it("falls back to the meeting chat's topic when no earlier run has a subject", async () => {
    chatReturns(200, { chatType: "meeting", topic: " Tina - Sprint Review " });

    const result = await resolveMeetingSubject("token", subjectless("19:meeting_abc@thread.v2"), {
      findPriorSubject: priorRun(null),
    });

    assert.deepEqual(result, { subject: "Tina - Sprint Review", source: "chatTopic" });
    assert.match(chatCalls[0], /\/chats\/19%3Ameeting_abc%40thread\.v2\?\$select=topic,chatType$/);
    assert.equal(parseSubject(result.subject).projectSlug, "tina");
  });

  it("still tries the chat topic when Cosmos can't be read", async () => {
    chatReturns(200, { chatType: "meeting", topic: "Tina - Sprint Review" });

    const result = await resolveMeetingSubject("token", subjectless("19:meeting_abc@thread.v2"), {
      findPriorSubject: priorRun(new Error("COSMOS_ENDPOINT is required")),
    });

    assert.deepEqual(result, { subject: "Tina - Sprint Review", source: "chatTopic" });
  });

  it("ignores a group chat's topic, which names the group rather than the meeting", async () => {
    chatReturns(200, { chatType: "group", topic: "Design team" });

    const result = await resolveMeetingSubject("token", subjectless("19:meeting_abc@thread.v2"), {
      findPriorSubject: priorRun(null),
    });

    assert.deepEqual(result, { subject: "", source: "none" });
  });

  it("doesn't read a group chat, whose ID isn't a meeting chat's", async () => {
    const result = await resolveMeetingSubject("token", subjectless("19:abc@thread.v2"), {
      findPriorSubject: priorRun(null),
    });

    assert.deepEqual(result, { subject: "", source: "none" });
    assert.deepEqual(chatCalls, []);
  });

  it("files a channel meeting with no earlier run under general, without reading the channel as a chat", async () => {
    // A channel meeting's thread is the channel; /chats answers it with 400
    for (const threadId of ["19:881bf4b4ec6d41a1aeebf5b2d174fa44@thread.skype", "19:abc123@thread.tacv2"]) {
      const result = await resolveMeetingSubject("token", subjectless(threadId), {
        findPriorSubject: priorRun(null),
      });

      assert.deepEqual(result, { subject: "", source: "none" });
      assert.equal(parseSubject(result.subject).projectSlug, "general");
    }
    assert.deepEqual(chatCalls, []);
  });

  it("files a meeting with no chat and no earlier run under general", async () => {
    const result = await resolveMeetingSubject(
      "token",
      { id: SERIES_ID, subject: "" },
      { findPriorSubject: priorRun(null) },
    );

    assert.deepEqual(result, { subject: "", source: "none" });
    assert.deepEqual(chatCalls, []);
  });
});


describe("external participants when publishing to the private Portal", () => {
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Staff>Hello</v>\n";

  function mockGraph(subject, transcript, ending, missingChat) {
    const staff = { id: "staff", displayName: "Staff [SSW]", userIdentityType: "aadUser" };
    const guest = { id: "anonymous-ava", displayName: "Ava", userIdentityType: "anonymousGuest" };
    function event(type, timestamp, detail) {
      return {
        createdDateTime: timestamp,
        lastModifiedDateTime: timestamp,
        eventDetail: { "@odata.type": `#microsoft.graph.${type}EventMessageDetail`, ...detail },
      };
    }
    const start = event("callStarted", "2026-12-15T23:40:00Z", {
      callId: "call", initiator: { user: ending === "call" ? staff : { ...staff, id: "caller" } },
    });
    globalThis.fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/token")) return Response.json({ access_token: "fake-token" });
      if (path.endsWith("/content")) return new Response(transcript);
      if (path.endsWith("/transcripts/transcript")) {
        return Response.json({
          callId: "call",
          createdDateTime: "2026-12-15T23:45:52Z",
          endDateTime: ending === "recording" ? "2026-12-16T00:30:00Z" : "2026-12-16T00:00:00Z",
        });
      }
      if (path.endsWith("/messages")) {
        if (ending !== "call") {
          const mediaEvent = ending === "transcript"
            ? event("callTranscript", "2026-12-16T00:30:00Z", { callId: "call" })
            : event("callRecording", "2026-12-16T00:00:00Z", { callId: "call", callRecordingStatus: "ended" });
          const events = [
            event("membersJoined", "2026-12-16T00:20:00Z", { members: [guest] }),
            event("membersJoined", "2026-12-15T23:50:00Z", { members: [{ ...staff, id: "attendee" }] }),
            event("membersLeft", "2026-12-15T23:49:00Z", { members: [{ ...staff, id: "early-leaver" }] }),
            start,
            mediaEvent,
          ];
          if (ending === "transcript") {
            events.push(event("callStarted", "2026-12-16T00:15:00Z", { callId: "later-call" }));
          }
          events.sort((a, b) => Date.parse(b.lastModifiedDateTime) - Date.parse(a.lastModifiedDateTime));
          return Response.json({ value: events });
        }
        return Response.json({ value: [
          event("callEnded", "2026-12-16T00:00:00Z", {
            callId: "call",
            callParticipants: [staff, guest].map((user) => ({ participant: { user } })),
          }),
          start,
        ] });
      }
      if (path.endsWith("/onlineMeetings/meeting")) {
        return Response.json({
          subject,
          chatInfo: missingChat ? undefined : { threadId: "19:meeting_test@thread.v2" },
          participants: {
            organizer: { identity: { user: staff } },
            attendees: [{ upn: "client@example.test", identity: { user: { id: "external" } } }],
          },
        });
      }
      throw new Error("Unexpected Graph request: " + path);
    };
  }

  function downloadMeeting(t, { subject = "Monthly Management Sprint", ending = "call", missingChat = false } = {}) {
    const outputDir = mkdtempSync(join(tmpdir(), "tiger-notification-intake-"));
    t.after(() => rmSync(outputDir, { recursive: true, force: true }));
    const args = [subject, vtt, ending, missingChat].map((value) => JSON.stringify(value));
    const preload = `(${mockGraph.toString()})(${args.join(",")})`;
    const child = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(preload),
      join(__dirname, "downloadTranscript.js"),
    ], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        GRAPH_CLIENT_ID: "client",
        GRAPH_CLIENT_SECRET: "secret",
        GRAPH_TENANT_ID: "tenant",
        GRAPH_USER_ID: "staff",
        GRAPH_MEETING_ID: "meeting",
        GRAPH_TRANSCRIPT_ID: "transcript",
        MEETING_FILTER_PATTERN: "sprint",
        OUTPUT_PATH: join(outputDir, "meeting.vtt"),
        SKIP_SUBJECT_FILTER: "false",
        USE_MOCK_TRANSCRIPT: "false",
      },
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }

  it("saves the transcript and retains the full attendance data for private reports", (t) => {
    const result = downloadMeeting(t);
    assert.equal(result.success, true);
    assert.ok(result.participants.some((p) => p.userIdentityType === "anonymousGuest"));
    assert.equal(readFileSync(result.transcriptPath, "utf8"), vtt);
  });

  it("keeps attendees on the report and card lists when only the recording ends", (t) => {
    const result = downloadMeeting(t, { ending: "recording" });
    assert.equal(result.success, true);
    assert.deepEqual(result.participants.map(({ userId }) => userId), ["attendee", "early-leaver", "caller"]);
    assert.deepEqual(result.notificationParticipants.map(({ userId }) => userId), ["staff", "attendee", "early-leaver", "caller"]);
  });

  it("uses the transcript end time for attendance when there is no recording or call end", (t) => {
    const result = downloadMeeting(t, { ending: "transcript" });
    assert.equal(result.success, true);
    assert.deepEqual(result.participants.map(({ userId }) => userId), ["attendee", "early-leaver", "caller"]);
    assert.deepEqual(result.notificationParticipants.map(({ userId }) => userId), ["staff", "attendee", "early-leaver", "caller"]);
  });

  it("falls back to notifying the organizer when attendance lookup cannot run", (t) => {
    const result = downloadMeeting(t, { missingChat: true });
    assert.equal(result.success, true);
    assert.deepEqual(result.participants, []);
    assert.deepEqual(result.notificationParticipants, [{ userId: "staff" }]);
  });

  it("keeps the subject filter and supplies invitee IDs for verified skip notifications", (t) => {
    const result = downloadMeeting(t, { subject: "Monthly Management" });
    assert.equal(result.skipped, true);
    assert.equal(result.skipReason, "subjectFilter");
    assert.deepEqual(result.participants, [{ userId: "staff" }, { userId: "external" }]);
  });

});
