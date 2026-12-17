#!/usr/bin/env node

/**
 * Download Transcript from Microsoft Graph API
 *
 * This script:
 * 1. Fetches meeting details from Graph API
 * 2. Filters: only processes meetings with "sprint" in subject
 * 3. Extracts project name and generates filename
 * 4. Downloads transcript content (VTT format)
 * 5. Outputs JSON result for entrypoint.sh to parse
 *
 * Usage:
 *   node download-transcript.js
 *
 * Required Environment Variables:
 *   GRAPH_CLIENT_ID      - App Registration client ID
 *   GRAPH_CLIENT_SECRET  - App Registration client secret
 *   GRAPH_TENANT_ID      - Azure AD tenant ID
 *   GRAPH_USER_ID        - Meeting organizer's user ID
 *   GRAPH_MEETING_ID     - Online meeting ID
 *   GRAPH_TRANSCRIPT_ID  - Transcript ID
 *
 * Optional:
 *   OUTPUT_PATH          - Where to save the file (default: ./dropzone/{filename})
 *   MEETING_SUBJECT_OVERRIDE - Subject passed to TriggerProcessing, used when
 *                          Graph returns none (organizer disabled)
 *
 * Output (JSON to stdout):
 *   Success: {"success": true, "transcriptPath": "...", "projectName": "...", "meetingDate": "...", "filename": "..."}
 *   Skipped: {"skipped": true, "reason": "..."}
 *   Error: {"error": true, "message": "..."}
 *
 * Exit Codes:
 *   0 = success or skipped
 *   1 = error
 */

const fs = require("fs").promises;
const path = require("path");
const { log } = require("../lib/logger");
const { sanitizeId } = require("../lib/sanitize");
const cosmos = require("../lib/cosmosClient");

// Configuration from environment
const CONFIG = {
  graphClientId: process.env.GRAPH_CLIENT_ID,
  graphClientSecret: process.env.GRAPH_CLIENT_SECRET,
  graphTenantId: process.env.GRAPH_TENANT_ID,
  userId: process.env.GRAPH_USER_ID,
  meetingId: process.env.GRAPH_MEETING_ID,
  transcriptId: process.env.GRAPH_TRANSCRIPT_ID,
  outputPath: process.env.OUTPUT_PATH,
  // Mock mode for local testing (bypasses Graph API)
  mockMode: process.env.USE_MOCK_TRANSCRIPT === "true",
  mockTranscriptPath: process.env.MOCK_TRANSCRIPT_PATH,
  mockMeetingSubject:
    process.env.MOCK_MEETING_SUBJECT || "[TestProject] Sprint Review",
  mockMeetingDate: process.env.MOCK_MEETING_DATE,
  // Meeting filter: regex pattern to match meeting subjects (default: "sprint")
  // Set to empty string or ".*" to process all meetings
  meetingFilterPattern: process.env.MEETING_FILTER_PATTERN || "sprint",
  // Skip subject filter when manually triggered (set by TriggerProcessing function)
  skipSubjectFilter: process.env.SKIP_SUBJECT_FILTER === "true",
  // Subject passed to TriggerProcessing, for meetings Graph returns without one
  subjectOverride: (process.env.MEETING_SUBJECT_OVERRIDE || "").trim(),
  // SSW tenant ID for filtering external meetings
  sswTenantId: "ac2f7c34-b935-48e9-abdc-11e5d4fcb2b0",
};

/**
 * Convert UTC timestamp to Australian Eastern Time date (YYYY-MM-DD)
 * Handles AEDT/AEST automatically based on the date
 */
function convertToAustralianDate(utcTimestamp) {
  if (!utcTimestamp) {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
  }
  return new Date(utcTimestamp).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
}

/**
 * Convert UTC timestamp to Australian Eastern Time (HHmmss format)
 * Handles AEDT/AEST automatically based on the date
 */
function convertToAustralianTime(utcTimestamp) {
  if (!utcTimestamp) {
    return new Date().toLocaleTimeString('en-GB', {
      timeZone: 'Australia/Sydney',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).replace(/:/g, '');
  }
  return new Date(utcTimestamp).toLocaleTimeString('en-GB', {
    timeZone: 'Australia/Sydney',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).replace(/:/g, '');
}

function validateConfig() {
  // In mock mode, only require the mock transcript path
  if (CONFIG.mockMode) {
    if (!CONFIG.mockTranscriptPath) {
      throw new Error(
        "Mock mode enabled but MOCK_TRANSCRIPT_PATH not set.\n" +
          "Set MOCK_TRANSCRIPT_PATH to a local .vtt file path.",
      );
    }
    return;
  }

  const required = [
    ["GRAPH_CLIENT_ID", CONFIG.graphClientId],
    ["GRAPH_CLIENT_SECRET", CONFIG.graphClientSecret],
    ["GRAPH_TENANT_ID", CONFIG.graphTenantId],
    ["GRAPH_USER_ID", CONFIG.userId],
    ["GRAPH_MEETING_ID", CONFIG.meetingId],
    ["GRAPH_TRANSCRIPT_ID", CONFIG.transcriptId],
  ];

  const missing = required
    .filter(([name, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables:\n  ${missing.join("\n  ")}`,
    );
  }
}

/**
 * Mock mode: Read local VTT file and simulate Graph API response
 */
async function runMockMode() {
  // Validate mock transcript file exists
  try {
    await fs.access(CONFIG.mockTranscriptPath);
  } catch (error) {
    throw new Error(
      `Mock transcript file not found: ${CONFIG.mockTranscriptPath}`,
    );
  }

  // Simulate meeting object
  const mockMeeting = {
    subject: CONFIG.mockMeetingSubject,
    startDateTime: CONFIG.mockMeetingDate
      ? `${CONFIG.mockMeetingDate}T10:00:00Z`
      : new Date().toISOString(),
  };

  // Filter: only process meetings matching the filter pattern
  const subject = mockMeeting.subject || "";
  if (CONFIG.skipSubjectFilter) {
    log("info", "Subject filter skipped (manual trigger)", { subject });
  } else if (!matchesMeetingFilter(subject)) {
    outputResult({
      skipped: true,
      reason: `Subject does not match filter pattern '${CONFIG.meetingFilterPattern}': "${subject}"`,
    });
    process.exit(0);
  }

  // Extract project name and generate filename
  const { displayName, projectSlug } = parseSubject(subject);
  const projectName = projectSlug;
  // In mock mode, use the mock date directly
  // Convert to Australian Eastern Time for consistency with real mode
  const mockTranscriptDate = CONFIG.mockMeetingDate
    ? `${CONFIG.mockMeetingDate}T10:00:00Z`
    : new Date().toISOString();
  const meetingDate = convertToAustralianDate(mockTranscriptDate);
  const filename = generateFilename(mockMeeting, mockTranscriptDate);

  // Read local VTT content
  const content = await fs.readFile(CONFIG.mockTranscriptPath, "utf-8");

  // Validate VTT content
  if (!content.startsWith("WEBVTT")) {
    log("warn", "Mock content may not be valid VTT format", {
      preview: content.substring(0, 100),
    });
  }

  // Save to dropzone (same as real mode)
  const transcriptPath = await saveTranscript(content, filename);

  // Mock values for notification (can be overridden via env)
  // Mock participants - can be set via MOCK_PARTICIPANTS as JSON array
  // Format: [{"userId": "...", "displayName": "..."}]
  const mockParticipants = process.env.MOCK_PARTICIPANTS
    ? JSON.parse(process.env.MOCK_PARTICIPANTS)
    : [];

  // Output result as JSON to stdout
  outputResult({
    success: true,
    transcriptPath,
    projectName,
    displayName,
    meetingDate,
    filename,
    meetingSubject: subject,
    participants: mockParticipants,
  });

  process.exit(0);
}

async function getGraphToken() {
  const tokenUrl = `https://login.microsoftonline.com/${CONFIG.graphTenantId}/oauth2/v2.0/token`;

  const params = new URLSearchParams({
    client_id: CONFIG.graphClientId,
    client_secret: CONFIG.graphClientSecret,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to acquire Graph token: ${response.status} - ${errorText}`,
    );
  }

  const data = await response.json();
  return data.access_token;
}

async function fetchMeeting(token) {
  const graphUrl = `https://graph.microsoft.com/v1.0/users/${CONFIG.userId}/onlineMeetings/${CONFIG.meetingId}`;

  const response = await fetch(graphUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to fetch meeting: ${response.status} - ${errorText}`,
    );
  }

  const meeting = await response.json();

  // Extract participant user IDs for Teams notification via Logic App
  // Format: [{userId}] as expected by send-teams-notification.js
  const participants = [];

  // Add organizer first
  if (meeting.participants?.organizer?.identity?.user?.id) {
    participants.push({
      userId: meeting.participants.organizer.identity.user.id,
    });
  }

  // Add attendees
  if (meeting.participants?.attendees) {
    for (const attendee of meeting.participants.attendees) {
      if (attendee.identity?.user?.id) {
        const userId = attendee.identity.user.id;
        // Skip if already added (avoid duplicates)
        if (!participants.some((p) => p.userId === userId)) {
          participants.push({ userId });
        }
      }
    }
  }

  return {
    ...meeting,
    participants,
  };
}

// A meeting chat's thread ID. Channel threads end @thread.skype or @thread.tacv2.
const MEETING_CHAT_ID = /^19:meeting_.+@thread\.v2$/;

/**
 * The topic of a meeting's chat, or "" when there is none to use. Only a
 * meeting chat's topic is the meeting title: a channel meeting's thread is the
 * channel itself, which /chats answers with 400, and a group chat's topic
 * names the group. So only meeting chat IDs are looked up. Never throws.
 * GET /chats/{chatId} (Chat.Read.All)
 */
async function fetchMeetingChatTopic(token, chatId) {
  if (!chatId) return "";
  if (!MEETING_CHAT_ID.test(chatId)) {
    log("info", "Not a meeting chat (likely a channel meeting), so no chat topic to use", { chatId });
    return "";
  }

  try {
    const graphUrl = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}?$select=topic,chatType`;
    const response = await fetch(graphUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      log("warn", `Could not read the meeting chat for its topic: ${response.status}`, { chatId });
      return "";
    }

    const chat = await response.json();
    return chat.chatType === "meeting" ? (chat.topic || "").trim() : "";
  } catch (error) {
    log("warn", "Could not read the meeting chat for its topic", { chatId, error: error.message });
    return "";
  }
}

/**
 * The meeting's subject, recovered when Graph leaves it out. Graph omits the
 * subject (and invitees) of a meeting whose organizer's account is disabled,
 * though it still serves the meeting by ID; without a subject the transcript
 * is filed under "general". Falls back to, in order:
 *   1. the subject passed to TriggerProcessing (MEETING_SUBJECT_OVERRIDE)
 *   2. our Cosmos record of an earlier run of the same meeting (a recurring
 *      series keeps one online meeting ID)
 *   3. the meeting chat's topic
 * The organizer's calendar event is not tried: the app has no calendar
 * permission, and a disabled organizer's mailbox may be gone.
 *
 * @returns {{ subject: string, source: "graph"|"manual"|"priorRun"|"chatTopic"|"none" }}
 */
async function resolveMeetingSubject(token, meeting, { findPriorSubject = cosmos.findPriorMeetingSubject } = {}) {
  const ids = { userId: CONFIG.userId, meetingId: CONFIG.meetingId };

  if (meeting.subject) {
    if (CONFIG.subjectOverride) {
      log("info", "Graph returned the subject, so the manual subject isn't needed", {
        ...ids,
        subject: meeting.subject,
        manualSubject: CONFIG.subjectOverride,
      });
    }
    return { subject: meeting.subject, source: "graph" };
  }

  if (CONFIG.subjectOverride) {
    log("info", "Graph returned no subject (organizer likely disabled), using the manual subject", {
      ...ids,
      subject: CONFIG.subjectOverride,
    });
    return { subject: CONFIG.subjectOverride, source: "manual" };
  }

  try {
    const prior = await findPriorSubject(CONFIG.meetingId);
    if (prior?.subject) {
      log("warn", "Graph returned no subject (organizer likely disabled), using the subject from an earlier run", {
        ...ids,
        subject: prior.subject,
        fromMeeting: `${prior.projectName}/${prior.meetingId}`,
      });
      return { subject: prior.subject, source: "priorRun" };
    }
  } catch (error) {
    log("warn", "Could not look up an earlier run of this meeting for its subject", {
      ...ids,
      error: error.message,
    });
  }

  const topic = await fetchMeetingChatTopic(token, meeting.chatInfo?.threadId);
  if (topic) {
    log("warn", "Graph returned no subject (organizer likely disabled), using the meeting chat's topic", {
      ...ids,
      subject: topic,
    });
    return { subject: topic, source: "chatTopic" };
  }

  log("warn", "Graph returned no subject and none could be recovered, filing under 'general'", {
    ...ids,
    chatId: meeting.chatInfo?.threadId || null,
  });
  return { subject: "", source: "none" };
}

async function fetchTranscriptMetadata(token) {
  // Graph API endpoint for transcript metadata (includes createdDateTime)
  // GET /users/{userId}/onlineMeetings/{meetingId}/transcripts/{transcriptId}
  const graphUrl = `https://graph.microsoft.com/v1.0/users/${CONFIG.userId}/onlineMeetings/${CONFIG.meetingId}/transcripts/${CONFIG.transcriptId}`;

  let lastError;
  let sawNotFound = false;
  for (let attempt = 0; attempt < TRANSCRIPT_FETCH_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const delayMs = Math.pow(2, attempt) * 1000;
      log("warn", "Transcript metadata not ready, retrying after backoff", {
        attempt: attempt + 1,
        delayMs,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const response = await fetch(graphUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (response.ok) {
      return await response.json();
    }

    const errorText = await response.text();
    lastError = new Error(
      `Failed to fetch transcript metadata: ${response.status} - ${errorText}`,
    );

    // 404 is retryable here: Graph fires the webhook before the transcript is
    // queryable, so a freshly created transcript can 404 for a while (#153).
    // Track whether ANY attempt 404'd — a trailing 5xx/429 after a run of
    // 404s must not disqualify the recovery path below.
    sawNotFound = sawNotFound || response.status === 404;
    const isTransient =
      response.status >= 500 ||
      response.status === 429 ||
      response.status === 404;
    if (!isTransient) {
      break;
    }
  }

  // Persistent 404: the notification's transcript ID can be stale or never
  // resolve (seen with channel meetings, and when recording is stopped and
  // restarted). Fall back to listing the meeting's transcripts and using the
  // newest one instead of declaring the run failed.
  if (sawNotFound) {
    const recovered = await recoverTranscriptFromList(token);
    if (recovered) {
      return recovered;
    }
  }

  throw lastError;
}

async function recoverTranscriptFromList(token) {
  // GET /users/{userId}/onlineMeetings/{meetingId}/transcripts
  // Follows @odata.nextLink so multi-page lists are fully considered.
  let listUrl = `https://graph.microsoft.com/v1.0/users/${CONFIG.userId}/onlineMeetings/${CONFIG.meetingId}/transcripts`;
  const transcripts = [];

  while (listUrl) {
    const response = await fetch(listUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      log("warn", `Failed to list meeting transcripts: ${response.status}`, {
        error: errorText,
      });
      return null;
    }

    const data = await response.json();
    transcripts.push(...(data.value || []));
    listUrl = data["@odata.nextLink"] || null;
  }

  // If the notified ID appears in the list, the ID is valid and Graph's
  // GET-by-id path is just lagging — substituting a DIFFERENT transcript
  // would process the wrong recording. Fail with the original error instead
  // (the failed card carries a Restart button for when Graph catches up).
  if (transcripts.some((tr) => tr.id === CONFIG.transcriptId)) {
    log("warn", "Notified transcript ID exists in list; not substituting", {
      transcriptId: CONFIG.transcriptId,
    });
    return null;
  }

  // Only consider transcripts recent enough to plausibly be the recording
  // this notification was about. Without this, a recurring meeting would
  // happily "recover" last week's transcript and report success (exit 0)
  // for stale data — worse than failing.
  const maxAgeMs = RECOVERY_MAX_AGE_HOURS * 60 * 60 * 1000;
  const cutoff = Date.now() - maxAgeMs;
  const candidates = transcripts.filter(
    (tr) =>
      tr.id !== CONFIG.transcriptId &&
      tr.createdDateTime &&
      new Date(tr.createdDateTime).getTime() >= cutoff,
  );
  if (candidates.length === 0) {
    log("warn", "No recent alternative transcripts to recover from", {
      transcriptCount: transcripts.length,
      maxAgeHours: RECOVERY_MAX_AGE_HOURS,
    });
    return null;
  }

  const newest = candidates.reduce((a, b) =>
    new Date(a.createdDateTime || 0) >= new Date(b.createdDateTime || 0)
      ? a
      : b,
  );

  log("warn", "Notified transcript ID not found, using newest from list", {
    notifiedTranscriptId: CONFIG.transcriptId,
    recoveredTranscriptId: newest.id,
    createdDateTime: newest.createdDateTime,
    transcriptCount: transcripts.length,
  });

  // Point the rest of the pipeline (content download) at the recovered ID.
  CONFIG.transcriptId = newest.id;
  return newest;
}

async function fetchChatMessagePage(token, graphUrl) {
  let invalidGroupId = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let delayMs = 1000;
    try {
      const response = await fetch(graphUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        return { page: await response.json() };
      }

      if (response.status === 429) {
        const retryAfterSeconds = Number(response.headers.get("Retry-After"));
        if (retryAfterSeconds > 0) delayMs = retryAfterSeconds * 1000;
      }
      const errorText = await response.text();
      invalidGroupId ||= response.status === 400 && errorText.includes("Group Id must be in GUID format");
      log("warn", `Failed to fetch chat messages: ${response.status}`, { attempt, error: errorText });
    } catch (error) {
      log("warn", "Failed to read chat messages from Graph", {
        attempt,
        error: error.message,
      });
    }
    if (attempt === 1) {
      log("warn", "Retrying Graph chat messages lookup", { delayMs });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return { invalidGroupId };
}

const CHAT_LOOKUP_PAGE_LIMIT = 25;

async function readCallMessages(token, endpoint, callId, earliestTime) {
  const query = new URLSearchParams({
    $top: "20",
    $orderby: "lastModifiedDateTime desc",
    $filter: `lastModifiedDateTime gt ${new Date(earliestTime).toISOString()}`,
  });
  let url = `${endpoint}?${query}`;
  let callStartTime;
  let callEndTime;
  let invalidGroupId = false;
  const messages = [];
  // 找不到通话边界时限制请求次数，避免重跑旧会议时遍历整个频道。
  for (let pageCount = 0; url && pageCount < CHAT_LOOKUP_PAGE_LIMIT; pageCount++) {
    const result = await fetchChatMessagePage(token, url);
    if (!result.page) {
      invalidGroupId = result.invalidGroupId;
      break;
    }
    const { page } = result;

    const events = page.value || [];
    messages.push(...events);
    for (const event of events) {
      if (event.eventDetail?.callId !== callId) continue;
      const timestamp = Date.parse(event.createdDateTime);
      if (!Number.isFinite(timestamp)) continue;
      if (event.eventDetail["@odata.type"] === "#microsoft.graph.callStartedEventMessageDetail") {
        callStartTime = Math.min(callStartTime ?? timestamp, timestamp);
      }
      if (event.eventDetail["@odata.type"] === "#microsoft.graph.callEndedEventMessageDetail") {
        callEndTime = Math.max(callEndTime ?? timestamp, timestamp);
      }
    }

    url = page["@odata.nextLink"];
    // 后续消息的修改时间早于通话开始时，其创建时间也早于通话开始。
    const oldestModified = Date.parse(events.at(-1)?.lastModifiedDateTime);
    if (
      callStartTime > earliestTime && callEndTime >= callStartTime &&
      (!url || oldestModified < callStartTime)
    ) {
      return { messages, callStartTime, callEndTime };
    }
    if (url && !url.startsWith("https://graph.microsoft.com/")) break;
  }
  return { messages, callStartTime, callEndTime, lookupFailed: true, invalidGroupId };
}

async function fetchActualParticipantsFromChat(token, chatId, callId, transcriptDate) {
  const endpoint = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}/messages`;
  const transcriptTime = Date.parse(transcriptDate);
  log("debug", "Fetching participants for call session", { chatId, callId });

  if (!Number.isFinite(transcriptTime)) return { participants: [], lookupFailed: true };

  const hourMs = 60 * 60 * 1000;
  let result = await readCallMessages(token, endpoint, callId, transcriptTime - 6 * hourMs);
  let messages = result.messages;
  if (result.invalidGroupId) {
    log("warn", "Retrying participant lookup with a narrower time range", { chatId, callId });
    result = await readCallMessages(token, endpoint, callId, transcriptTime - hourMs);
    messages = messages.concat(result.messages);
  }
  if (result.lookupFailed) {
    log("warn", "Could not read the complete call time range", { chatId, callId });
  }
  const { callStartTime, callEndTime } = result;

  // Collect unique participants from multiple event types
  const participantMap = new Map(); // Use Map to dedupe by ID

  // Helper: add or update participant, prefer non-empty displayName
  function addOrUpdateParticipant(map, id, data) {
    const existing = map.get(id);
    if (existing) {
      // Prefer non-empty displayName
      if (!existing.displayName && data.displayName) {
        existing.displayName = data.displayName;
      }
      // Prefer non-empty tenantId
      if (!existing.tenantId && data.tenantId) {
        existing.tenantId = data.tenantId;
      }
      // Prefer non-empty userIdentityType
      if (!existing.userIdentityType && data.userIdentityType) {
        existing.userIdentityType = data.userIdentityType;
      }
    } else {
      map.set(id, data);
    }
  }

  // 用实际通话边界识别没有 callId 的入会和离会事件。
  for (const msg of messages) {
    const eventType = msg.eventDetail?.["@odata.type"];
    const eventCallId = msg.eventDetail?.callId;
    const eventTime = new Date(msg.createdDateTime);

    // 1. callRecordingEventMessageDetail - person who started/stopped recording (has callId)
    if (
      eventType === "#microsoft.graph.callRecordingEventMessageDetail" &&
      eventCallId === callId
    ) {
      const initiator = msg.eventDetail?.initiator?.user;
      if (initiator?.id) {
        addOrUpdateParticipant(participantMap, initiator.id, {
          userId: initiator.id,
          displayName: initiator.displayName || "",
          tenantId: initiator.tenantId || "",
          userIdentityType: initiator.userIdentityType || "",
        });
      }
    }

    // 2. callStartedEventMessageDetail - meeting initiator (has callId)
    if (
      eventType === "#microsoft.graph.callStartedEventMessageDetail" &&
      eventCallId === callId
    ) {
      const initiator = msg.eventDetail?.initiator?.user;
      if (initiator?.id) {
        addOrUpdateParticipant(participantMap, initiator.id, {
          userId: initiator.id,
          displayName: initiator.displayName || "",
          tenantId: initiator.tenantId || "",
          userIdentityType: initiator.userIdentityType || "",
        });
      }
    }

    // 3. membersJoinedEventMessageDetail - people who joined (no callId, use time range)
    if (eventType === "#microsoft.graph.membersJoinedEventMessageDetail") {
      const isInTimeRange = eventTime >= callStartTime && eventTime <= callEndTime;

      if (isInTimeRange) {
        const members = msg.eventDetail?.members || [];
        for (const member of members) {
          if (member.id) {
            addOrUpdateParticipant(participantMap, member.id, {
              userId: member.id,
              displayName: member.displayName || "",
              tenantId: member.tenantId || "",
              userIdentityType: member.userIdentityType || "",
            });
          }
        }
      }
    }

    // 4. membersLeftEventMessageDetail - people who left (no callId, use time range)
    if (eventType === "#microsoft.graph.membersLeftEventMessageDetail") {
      const isInTimeRange = eventTime >= callStartTime && eventTime <= callEndTime;

      if (isInTimeRange) {
        const members = msg.eventDetail?.members || [];
        for (const member of members) {
          if (member.id) {
            addOrUpdateParticipant(participantMap, member.id, {
              userId: member.id,
              displayName: member.displayName || "",
              tenantId: member.tenantId || "",
              userIdentityType: member.userIdentityType || "",
            });
          }
        }
      }
    }

    // 5. callEndedEventMessageDetail - has callParticipants with full displayName (has callId)
    if (
      eventType === "#microsoft.graph.callEndedEventMessageDetail" &&
      eventCallId === callId
    ) {
      const callParticipants = msg.eventDetail?.callParticipants || [];
      for (const cp of callParticipants) {
        const user = cp.participant?.user;
        if (user?.id) {
          addOrUpdateParticipant(participantMap, user.id, {
            userId: user.id,
            displayName: user.displayName || "",
            tenantId: user.tenantId || "",
            userIdentityType: user.userIdentityType || "",
          });
        }
      }
    }
  }

  const participants = Array.from(participantMap.values());

  // 读取不完整时保留已确认的参会者供外部人员检查，卡片仍只发给组织者。
  if (result.lookupFailed) return { participants, lookupFailed: true };

  log("info", `Found ${participants.length} participants for call session`, {
    callId,
    participants: participants.map((p) => p.displayName || p.userId),
  });

  return { participants, callStartTime: new Date(callStartTime), callEndTime: new Date(callEndTime) };
}

/**
 * Detect whether a VTT transcript contains speaker labels (<v> tags)
 * and count unique tagged speakers. This helps Claude adapt its analysis
 * strategy for boardroom scenarios where some/all speakers lack labels.
 * @param {string} content - Raw VTT content
 * @returns {{hasSpeakerLabels: boolean, taggedSpeakerCount: number, taggedSpeakers: string[]}}
 */
function detectVttSpeakerLabels(content) {
  const speakerMatches = content.match(/<v ([^>]+)>/g);
  if (!speakerMatches || speakerMatches.length === 0) {
    return { hasSpeakerLabels: false, taggedSpeakerCount: 0, taggedSpeakers: [] };
  }
  const uniqueSpeakers = [
    ...new Set(speakerMatches.map((m) => m.replace(/<v ([^>]+)>/, "$1"))),
  ];
  return {
    hasSpeakerLabels: true,
    taggedSpeakerCount: uniqueSpeakers.length,
    taggedSpeakers: uniqueSpeakers,
  };
}

/**
 * Extract invitee names from meeting participants (organizer + attendees).
 * Derives display names from UPNs (e.g., "DanielMackay@ssw.com.au" -> "Daniel Mackay").
 * @param {Object} meeting - Meeting object from Graph API
 * @returns {Array<{upn: string, derivedName: string, userId: string, role: string}>}
 */
function extractInviteeNames(meeting) {
  const invitees = [];

  function deriveNameFromUpn(upn) {
    if (!upn) return null;
    // Extract the part before @ and split on camelCase boundaries
    const localPart = upn.split("@")[0];
    // Insert spaces before uppercase letters: "DanielMackay" -> "Daniel Mackay"
    const name = localPart.replace(/([a-z])([A-Z])/g, "$1 $2");
    return name;
  }

  // Add organizer
  if (meeting.participants?.organizer) {
    const org = meeting.participants.organizer;
    invitees.push({
      upn: org.upn || "",
      derivedName: deriveNameFromUpn(org.upn),
      userId: org.identity?.user?.id || "",
      role: "organizer",
    });
  }

  // Add attendees
  if (meeting.participants?.attendees) {
    for (const att of meeting.participants.attendees) {
      // Skip service/room accounts (e.g., SSWYakShaver@sswcom.onmicrosoft.com)
      const upn = att.upn || "";
      if (upn.includes("@sswcom.onmicrosoft.com")) continue;

      invitees.push({
        upn,
        derivedName: deriveNameFromUpn(upn),
        userId: att.identity?.user?.id || "",
        role: "attendee",
      });
    }
  }

  return invitees;
}

function parseVttTimestamp(ts) {
  const match = ts.match(/(\d+):(\d+):(\d+)\.(\d+)/);
  if (!match) return null;
  return (
    parseInt(match[1]) * 3600 +
    parseInt(match[2]) * 60 +
    parseInt(match[3]) +
    parseInt(match[4]) / 1000
  );
}

function parseDurationFromVtt(content) {
  if (!content) {
    log("debug", "parseDurationFromVtt: no content");
    return null;
  }
  const timestamps = content.match(/\d+:\d+:\d+\.\d+/g);
  if (!timestamps || timestamps.length < 2) {
    log("debug", "parseDurationFromVtt: insufficient timestamps", {
      found: timestamps ? timestamps.length : 0,
      contentPreview: content.substring(0, 200),
    });
    return null;
  }
  const first = parseVttTimestamp(timestamps[0]);
  const last = parseVttTimestamp(timestamps[timestamps.length - 1]);
  const durationSec = Math.round(last - first);
  log("debug", "parseDurationFromVtt: calculated", {
    firstTs: timestamps[0],
    lastTs: timestamps[timestamps.length - 1],
    firstSec: first,
    lastSec: last,
    durationSec,
    totalTimestamps: timestamps.length,
  });
  if (first === null || last === null) return null;
  return durationSec > 0 ? durationSec : null;
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return null;
  if (seconds < 60) return `${seconds} sec`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remainMins = mins % 60;
  if (remainMins === 0) return `${hrs} hr`;
  return `${hrs} hr ${remainMins} min`;
}

// Number of times to attempt the transcript metadata and content fetches.
// Each retry waits 2^attempt seconds (2s, 4s, 8s ... 128s), totalling ~4
// minutes worst-case per fetch. Graph notifies the webhook before the
// transcript is fully readable, so both endpoints can return 404 or 5xx for a
// while after the notification fires (#153).
const TRANSCRIPT_FETCH_ATTEMPTS = 8;

// When recovering from the transcript list (notified ID never resolves), only
// substitute a transcript created within this window. Recurring meetings keep
// old transcripts on the same onlineMeeting — without a recency cut-off the
// recovery would happily process last week's recording. 72h covers webhook
// runs and restarts clicked a day or two later.
const RECOVERY_MAX_AGE_HOURS =
  Number(process.env.RECOVERY_MAX_AGE_HOURS) || 72;

async function downloadTranscriptContent(token) {
  // Graph API endpoint for transcript content
  // GET /users/{userId}/onlineMeetings/{meetingId}/transcripts/{transcriptId}/content?$format=text/vtt
  const graphUrl = `https://graph.microsoft.com/v1.0/users/${CONFIG.userId}/onlineMeetings/${CONFIG.meetingId}/transcripts/${CONFIG.transcriptId}/content?$format=text/vtt`;

  let lastError;
  for (let attempt = 0; attempt < TRANSCRIPT_FETCH_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const delayMs = Math.pow(2, attempt) * 1000;
      log("warn", "Transcript not ready, retrying after backoff", {
        attempt: attempt + 1,
        delayMs,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const response = await fetch(graphUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (response.ok) {
      return await response.text();
    }

    const errorText = await response.text();
    lastError = new Error(
      `Failed to download transcript: ${response.status} - ${errorText}`,
    );

    // Retry transient server errors (5xx), rate limits (429), and 404s —
    // freshly created transcripts 404 until Graph's read path catches up
    // (#153). Other 4xx auth/permission errors will not heal on retry.
    const isTransient =
      response.status >= 500 ||
      response.status === 429 ||
      response.status === 404;
    if (!isTransient) {
      break;
    }
  }

  throw lastError;
}

function parseSubject(subject) {
  if (!subject) return { displayName: "general", projectSlug: "general", title: "meeting" };

  let displayName = null;
  let title = subject;

  // Format 1: [ProjectName] Meeting Title
  const bracketMatch = subject.match(/^\[([^\]]+)\]\s*(.*)$/);
  if (bracketMatch) {
    displayName = bracketMatch[1].trim();
    title = bracketMatch[2].trim() || "meeting";
  }

  // Format 2: ProjectName - Meeting Title (dash separator)
  // Support both hyphen (-), en dash (–), and em dash (—)
  if (!displayName) {
    const dashMatch = subject.match(/^([^-–—]+)\s*[-–—]\s*(.+)$/);
    if (dashMatch) {
      const projectPart = dashMatch[1].trim();
      if (projectPart.length <= 30 && !projectPart.includes(" and ")) {
        displayName = projectPart;
        title = dashMatch[2].trim();
      }
    }
  }

  // Format 3: ProjectName: Meeting Title (colon separator)
  if (!displayName) {
    const colonMatch = subject.match(/^([^:]+)\s*:\s*(.+)$/);
    if (colonMatch) {
      const projectPart = colonMatch[1].trim();
      if (projectPart.length <= 30 && !projectPart.includes(" and ")) {
        displayName = projectPart;
        title = colonMatch[2].trim();
      }
    }
  }

  const resolvedName = displayName || "general";
  return {
    displayName: resolvedName,
    projectSlug: sanitizeId(resolvedName) || "general",
    title,
  };
}

function extractProjectName(subject) {
  return parseSubject(subject).projectSlug;
}

function generateFilename(meeting, transcriptDate) {
  // Use transcript createdDateTime (actual recording time)
  // Format: {date}-{time}.vtt (date+time is sufficient for uniqueness)
  // This becomes the deploy path {project}/{date}-{time}; the host comes from DASHBOARD_BASE_URL
  // Convert to Australian Eastern Time for correct local date
  const date = convertToAustralianDate(transcriptDate);
  const time = convertToAustralianTime(transcriptDate);
  return `${date}-${time}.vtt`;
}

async function saveTranscript(content, filename) {
  let outputPath;

  if (CONFIG.outputPath) {
    outputPath = CONFIG.outputPath;
  } else {
    const tempDir = path.join(process.cwd(), "dropzone");
    await fs.mkdir(tempDir, { recursive: true });
    outputPath = path.join(tempDir, filename);
  }

  await fs.writeFile(outputPath, content, "utf-8");

  return outputPath;
}

function outputResult(result) {
  console.log(JSON.stringify(result));
}

function matchesMeetingFilter(subject) {
  const pattern = CONFIG.meetingFilterPattern;

  // No filter or wildcard = process all
  if (!pattern || pattern === ".*" || pattern === "*") {
    return true;
  }

  try {
    const regex = new RegExp(pattern, "i"); // Case-insensitive
    return regex.test(subject || "");
  } catch (error) {
    // Invalid regex, fallback to simple includes
    log("warn", `Invalid filter pattern '${pattern}', using simple match`, {
      error: error.message,
    });
    return (subject || "").toLowerCase().includes(pattern.toLowerCase());
  }
}

/**
 * Check if a person is external (non-SSW)
 * Unified check for both meeting invitees and call participants
 * @param {Object} person - Person object with optional fields: upn, displayName, tenantId, userIdentityType, role
 * @returns {{isExternal: boolean, reason: string}}
 */
function isExternalPerson(person) {
  // Check 1: UPN contains "client" (case insensitive) - for invitees
  if (person.upn && person.upn.toLowerCase().includes("client")) {
    return {
      isExternal: true,
      reason: `UPN contains 'client': ${person.upn}`,
    };
  }

  // Check 2: Non-AAD user type (anonymousGuest, personalMicrosoftAccountUser, etc.)
  if (person.userIdentityType && person.userIdentityType !== "aadUser") {
    return {
      isExternal: true,
      reason: `Non-AAD user type: ${person.userIdentityType}`,
    };
  }

  // Check 3: Different tenant
  if (person.tenantId && person.tenantId !== CONFIG.sswTenantId) {
    return {
      isExternal: true,
      reason: `Different tenantId: ${person.displayName || person.upn || person.userId}`,
    };
  }

  // Check 4: displayName doesn't include "SSW" (only if present and non-empty)
  // Skip if displayName is null/undefined/empty to avoid false positives
  if (
    person.displayName &&
    person.displayName.trim() !== "" &&
    !person.displayName.toUpperCase().includes("SSW")
  ) {
    return {
      isExternal: true,
      reason: `displayName doesn't include 'SSW': ${person.displayName}`,
    };
  }

  return { isExternal: false, reason: "" };
}

/**
 * Check if meeting has external participants based on meeting invite list (organizer + attendees)
 * @param {Object} meeting - Meeting object from Graph API
 * @returns {{hasExternal: boolean, reason: string}} result with reason if external found
 */
function checkMeetingInviteesForExternal(meeting) {
  const invitees = [];

  // Add organizer
  if (meeting.participants?.organizer) {
    const org = meeting.participants.organizer;
    invitees.push({
      role: "organizer",
      upn: org.upn || "",
      displayName: org.identity?.user?.displayName || "",
      tenantId: org.identity?.user?.tenantId || "",
    });
  }

  // Add attendees
  if (meeting.participants?.attendees) {
    for (const att of meeting.participants.attendees) {
      invitees.push({
        role: "attendee",
        upn: att.upn || "",
        displayName: att.identity?.user?.displayName || "",
        tenantId: att.identity?.user?.tenantId || "",
      });
    }
  }

  log("debug", "Checking meeting invitees for external users", {
    inviteeCount: invitees.length,
    invitees: invitees.map((i) => ({
      role: i.role,
      upn: i.upn,
      displayName: i.displayName,
    })),
  });

  for (const invitee of invitees) {
    const check = isExternalPerson(invitee);
    if (check.isExternal) {
      log("info", `Found external invitee: ${check.reason}`, {
        role: invitee.role,
      });
      return { hasExternal: true, reason: check.reason };
    }
  }

  return { hasExternal: false, reason: "" };
}

/**
 * Check if meeting has external participants from chat messages
 * @param {Array} participants - Array of {userId, displayName, tenantId, userIdentityType}
 * @returns {boolean} true if any external participant found
 */
function hasExternalParticipants(participants) {
  if (!participants || participants.length === 0) {
    return false; // No participants = can't determine, allow through
  }

  for (const p of participants) {
    const check = isExternalPerson(p);
    if (check.isExternal) {
      log("info", `Found external participant: ${check.reason}`);
      return true;
    }
  }

  return false;
}

async function main() {
  // Track meeting context for error reporting. Hoisted to the outer scope so
  // that the catch block below can surface them in the error output, allowing
  // entrypoint.sh to send a "failed" notification even when the pipeline dies
  // before saving the transcript.
  let meetingSubject = null;
  let chatParticipants = [];
  let participantLookupFailed = false;

  try {
    // Validate configuration (checks mock mode or Graph API config)
    validateConfig();

    // Mock mode: use local file instead of Graph API
    if (CONFIG.mockMode) {
      return await runMockMode();
    }

    // Get access token
    const token = await getGraphToken();

    // Fetch meeting details
    const meeting = await fetchMeeting(token);

    // Log meeting context early so we know which meeting failed if errors occur later
    const { subject, source: subjectSource } = await resolveMeetingSubject(token, meeting);
    meetingSubject = subject; // Store for error reporting
    log("info", "Processing meeting", {
      subject,
      subjectSource,
      userId: CONFIG.userId,
      meetingId: CONFIG.meetingId,
    });

    // Fetch transcript metadata to get actual recording date and callId
    // Moved before subject filter so duration is available for skipped notifications
    const transcriptMeta = await fetchTranscriptMetadata(token);
    const transcriptDate = transcriptMeta.createdDateTime;
    const callId = transcriptMeta.callId;

    // Get actual participants from chat messages
    const chatId = meeting.chatInfo?.threadId;
    if (chatId && callId) {
      const chatResult = await fetchActualParticipantsFromChat(
        token,
        chatId,
        callId,
        transcriptDate,
      );
      chatParticipants = chatResult.participants;
      participantLookupFailed = chatResult.lookupFailed === true;
    } else {
      participantLookupFailed = true;
      log(
        "warn",
        "No chatId or callId found, cannot fetch actual participants",
        { chatId, callId },
      );
    }

    // Download transcript content early so VTT duration is available for all notification types
    const content = await downloadTranscriptContent(token);

    // Validate VTT content
    if (!content.startsWith("WEBVTT")) {
      log("warn", "Downloaded content may not be valid VTT format", {
        preview: content.substring(0, 100),
      });
    }

    // Calculate duration from VTT timestamps (actual recording duration, not call session)
    const meetingDurationSeconds = parseDurationFromVtt(content);
    const meetingDuration = formatDuration(meetingDurationSeconds);
    log("info", "Meeting duration from VTT", {
      durationSeconds: meetingDurationSeconds,
      formatted: meetingDuration,
    });

    // Filter: check meeting invitees (organizer + attendees) for external users
    // External = UPN contains "client" OR displayName doesn't include "SSW" OR different tenantId
    // IMPORTANT: Must run BEFORE subject filter so external meetings are silently dropped
    // (subject filter sends "skipped" notifications — external meetings must not trigger those)
    const inviteeCheck = checkMeetingInviteesForExternal(meeting);
    if (inviteeCheck.hasExternal) {
      outputResult({
        skipped: true,
        reason: `Meeting has external invitees: ${inviteeCheck.reason}`,
        meetingDuration,
      });
      process.exit(0);
    }

    // Filter: skip meetings with external participants (non-SSW tenantId)
    // Uses chatParticipants already fetched above
    if (hasExternalParticipants(chatParticipants)) {
      outputResult({
        skipped: true,
        reason: `Meeting has external participants (non-SSW): "${subject}"`,
        meetingDuration,
      });
      process.exit(0);
    }

    if (CONFIG.skipSubjectFilter) {
      log("info", "Subject filter skipped (manual trigger)", { subject });
    } else if (!matchesMeetingFilter(subject)) {
      outputResult({
        skipped: true,
        skipReason: "subjectFilter",
        reason: `Subject does not match filter pattern '${CONFIG.meetingFilterPattern}': "${subject}"`,
        meetingSubject: subject,
        joinWebUrl: meeting.joinWebUrl || "",
        // So the card's Process Anyway queues this transcript, not every one
        transcriptId: CONFIG.transcriptId,
        participants: meeting.participants || [],
        meetingDuration,
      });
      process.exit(0);
    }

    // Extract project name and generate filename using transcript date
    // Convert to Australian Eastern Time for correct local date
    const { displayName, projectSlug } = parseSubject(subject);
    const projectName = projectSlug;
    const meetingDate = convertToAustralianDate(transcriptDate);
    const filename = generateFilename(meeting, transcriptDate);

    // Detect VTT speaker label format (for boardroom vs individual join scenarios)
    const vttInfo = detectVttSpeakerLabels(content);
    log("info", "VTT speaker label detection", vttInfo);

    // Extract invitee names from meeting invite list (for participant resolution)
    const invitees = extractInviteeNames(meeting);
    log("info", `Extracted ${invitees.length} invitees from meeting invite`, {
      invitees: invitees.map((i) => ({ name: i.derivedName, role: i.role })),
    });

    // Save transcript to file (only reached if meeting passes all filters)
    const transcriptPath = await saveTranscript(content, filename);

    // 查人失败时只给组织者发卡片，参会者筛选仍使用实际查询结果。
    if (participantLookupFailed) {
      log("warn", "Participant lookup failed; notifying only the meeting organizer", {
        meetingId: CONFIG.meetingId,
      });
    }

    // Output result as JSON to stdout (includes notification info)
    // transcriptId reflects the transcript actually processed — it differs
    // from GRAPH_TRANSCRIPT_ID when list recovery substituted a newer one.
    outputResult({
      success: true,
      transcriptPath,
      transcriptId: CONFIG.transcriptId,
      projectName,
      displayName,
      meetingDate,
      filename,
      meetingSubject: subject,
      participants: participantLookupFailed ? [] : chatParticipants,
      ...(participantLookupFailed && {
        notificationParticipants: [{ userId: CONFIG.userId }],
      }),
      meetingDuration,
      invitees,
      vttInfo,
    });

    process.exit(0);
  } catch (error) {
    // Include meeting context in error log if available
    const errorContext = {
      name: error.name,
      stack: error.stack,
      userId: CONFIG.userId,
      meetingId: CONFIG.meetingId,
    };
    if (meetingSubject) {
      errorContext.meetingSubject = meetingSubject;
    }
    log("error", error.message, errorContext);

    // Include meeting subject and any participants we managed to fetch before
    // failing, so entrypoint.sh can route a "failed" notification to them.
    const errorOutput = {
      error: true,
      message: meetingSubject
        ? `[${meetingSubject}] ${error.message}`
        : error.message,
      meetingSubject: meetingSubject || "",
      participants: participantLookupFailed ? [] : chatParticipants,
    };
    outputResult(errorOutput);
    process.exit(1);
  }
}

// Run if executed directly
if (require.main === module) {
  main();
}

// Export for testing
module.exports = {
  getGraphToken,
  fetchMeeting,
  fetchMeetingChatTopic,
  resolveMeetingSubject,
  fetchTranscriptMetadata,
  recoverTranscriptFromList,
  fetchActualParticipantsFromChat,
  downloadTranscriptContent,
  saveTranscript,
  parseSubject,
  extractProjectName,
  generateFilename,
  matchesMeetingFilter,
  isExternalPerson,
  checkMeetingInviteesForExternal,
  hasExternalParticipants,
  detectVttSpeakerLabels,
  extractInviteeNames,
  validateConfig,
  runMockMode,
  convertToAustralianDate,
  convertToAustralianTime,
  CONFIG,
};
