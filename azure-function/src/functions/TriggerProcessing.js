const { app, output } = require("@azure/functions");
const { meetingIdFromJoinUrl, latestOccurrenceTranscripts } = require("./meetingId");

/**
 * Manual trigger for transcript processing.
 *
 * Accepts a Teams meeting join URL, resolves it to Graph API IDs,
 * discovers available transcripts, and queues them for processing.
 *
 * This bypasses the automatic subject filter (e.g. "sprint" keyword).
 * Meetings with external participants can be processed for the private Portal.
 *
 * GET is non-destructive (shows a confirmation page). Only POST enqueues.
 * Teams link previews, Defender Safe Links, and other URL scanners issue GETs,
 * so the destructive action must sit behind an explicit form submission.
 *
 * Usage:
 *   POST /api/TriggerProcessing
 *   Body: { "joinUrl": "https://teams.microsoft.com/l/meetup-join/...", "transcriptId": "...", "subject": "..." }
 *   (or POST with the same ?joinUrl=...&transcriptId=...&subject=... query string)
 *
 *   transcriptId is optional. The "skipped" card passes the transcript it is
 *   about, so each card processes only its own transcript. Without it, every
 *   transcript from the meeting's latest occurrence is queued.
 *
 *   subject is optional. Graph leaves out the subject of a meeting whose
 *   organizer is disabled, which would file it under "general". The processor
 *   uses this subject when Graph's is missing; Graph's still wins when present.
 *
 *   GET /api/TriggerProcessing?joinUrl=... renders a confirmation page.
 */

const LOG_PREFIX = "[TIGER]";

// Longer than any real meeting title. It ends up in the job env, dashboard and cards.
const MAX_SUBJECT_LENGTH = 255;

/** A caller-supplied subject, trimmed and capped, or "" to ignore it. */
function cleanSubject(value) {
  return typeof value === "string" ? value.trim().slice(0, MAX_SUBJECT_LENGTH).trim() : "";
}

const TIGER_LOGO_URL =
  process.env.TIGER_LOGO_URL ||
  "https://satigerstagingweb.blob.core.windows.net/assets/Logo.png";

/**
 * Generate HTML response page for browser requests
 */
function generateHtmlResponse(success, message, details = {}) {
  const iconHtml = success
    ? `<img src="${TIGER_LOGO_URL}" alt="" class="icon icon-img">`
    : `<div class="icon">❌</div>`;
  const title = success ? "Processing Queued" : "Trigger Failed";
  const bgColor = success ? "#d4edda" : "#f8d7da";
  const textColor = success ? "#155724" : "#721c24";
  const borderColor = success ? "#c3e6cb" : "#f5c6cb";

  const detailsHtml = details.subject
    ? `<div class="details">
        <p><strong>Meeting:</strong> ${escapeHtml(details.subject)}</p>
        ${details.transcriptCreated ? `<p><strong>Transcript:</strong> ${new Date(details.transcriptCreated).toLocaleString()}</p>` : ""}
      </div>`
    : "";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} - SSW Tiger</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      margin: 0;
      background: #f5f5f5;
    }
    .card {
      background: white;
      border-radius: 12px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.1);
      padding: 40px;
      text-align: center;
      max-width: 400px;
    }
    .icon { font-size: 64px; line-height: 1; margin-bottom: 20px; }
    .icon-img {
      display: inline-block;
      width: 64px;
      height: 64px;
      object-fit: contain;
    }
    .title { font-size: 24px; font-weight: 600; margin-bottom: 12px; color: #333; }
    .message {
      padding: 16px;
      border-radius: 8px;
      background: ${bgColor};
      color: ${textColor};
      border: 1px solid ${borderColor};
      margin-bottom: 20px;
    }
    .details { font-size: 14px; color: #555; text-align: left; margin-bottom: 16px; }
    .details p { margin: 4px 0; }
    .close-hint { margin-top: 20px; color: #999; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    ${iconHtml}
    <div class="title">${title}</div>
    <div class="message">${escapeHtml(message)}</div>
    ${detailsHtml}
    <div class="close-hint">You can close this window now.</div>
  </div>
</body>
</html>`;
}

/**
 * Return response based on request type (HTML for browser, JSON for API)
 */
function createResponse(request, success, message, statusCode, details = {}) {
  const acceptHeader = request.headers.get("accept") || "";
  const isJsonRequest = acceptHeader.includes("application/json");

  if (isJsonRequest) {
    return {
      status: statusCode,
      jsonBody: success
        ? { success: true, message, ...details }
        : { error: true, message, ...details },
    };
  }

  return {
    status: statusCode,
    headers: { "Content-Type": "text/html" },
    body: generateHtmlResponse(success, message, details),
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function generateConfirmationResponse(request) {
  const formAction = escapeHtml(request.url);

  return {
    status: 200,
    headers: {
      "Content-Type": "text/html",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
    body: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Process Meeting - SSW Tiger</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      margin: 0;
      background: #f5f5f5;
      color: #333;
    }
    .card {
      background: white;
      border-radius: 12px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.1);
      padding: 40px;
      text-align: center;
      max-width: 420px;
    }
    .title { font-size: 24px; font-weight: 600; margin-bottom: 12px; }
    .message { color: #555; line-height: 1.5; margin-bottom: 24px; }
    .keep-hint { color: #777; font-size: 14px; margin-top: 16px; }
    button {
      border-radius: 8px;
      border: 0;
      padding: 12px 18px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      background: #CC4141;
      color: white;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="title">Process this meeting anyway?</div>
    <div class="message">This meeting did not match the automatic processing criteria. Confirm to run the full analysis and generate a dashboard. You'll receive a Teams notification when it's ready.</div>
    <form method="POST" action="${formAction}">
      <button type="submit">Process Anyway</button>
    </form>
    <div class="keep-hint">To skip processing, close this tab.</div>
  </div>
</body>
</html>`,
  };
}

function getRequestDiagnostics(request) {
  return {
    method: request.method,
    userAgent: request.headers.get("user-agent") || "",
    forwardedFor: request.headers.get("x-forwarded-for") || "",
    referer:
      request.headers.get("referer") || request.headers.get("referrer") || "",
  };
}

function structuredLog(context, level, message, data = {}) {
  const logEntry = {
    level,
    message: `${LOG_PREFIX} ${message}`,
    ...data,
  };

  if (level === "error") {
    context.error(JSON.stringify(logEntry));
  } else if (level === "warn") {
    context.warn(JSON.stringify(logEntry));
  } else {
    context.log(JSON.stringify(logEntry));
  }
}

// Queue output binding (same queue as TranscriptWebhook)
const queueOutput = output.storageQueue({
  queueName: "transcript-notifications",
  connection: "AzureWebJobsStorage",
});

/**
 * Parse a Teams meeting join URL to extract the organizer's user ID.
 *
 * Join URL format:
 *   https://teams.microsoft.com/l/meetup-join/19%3ameeting_XXX%40thread.v2/0?context=%7b%22Tid%22%3a%22TENANT_ID%22%2c%22Oid%22%3a%22USER_ID%22%7d
 *
 * The `context` query parameter is URL-encoded JSON containing:
 *   { "Tid": "tenant-id", "Oid": "organizer-user-id" }
 */
function parseJoinUrl(joinUrl) {
  try {
    const url = new URL(joinUrl);

    // Validate it's a Teams meeting URL
    if (
      !url.hostname.includes("teams.microsoft.com") &&
      !url.hostname.includes("teams.live.com")
    ) {
      return { error: "Not a valid Teams meeting URL" };
    }

    const contextParam = url.searchParams.get("context");
    if (!contextParam) {
      return { error: "Missing 'context' parameter in join URL" };
    }

    const context = JSON.parse(contextParam);
    const userId = context.Oid;
    const tenantId = context.Tid;

    if (!userId) {
      return { error: "Could not extract organizer ID (Oid) from join URL" };
    }

    return { userId, tenantId, joinUrl };
  } catch (err) {
    return { error: `Failed to parse join URL: ${err.message}` };
  }
}

/**
 * Get a Graph API access token using client credentials.
 */
async function getGraphToken() {
  const tenantId = process.env.GRAPH_TENANT_ID;
  const clientId = process.env.GRAPH_CLIENT_ID;
  const clientSecret = process.env.GRAPH_CLIENT_SECRET;

  if (!tenantId || !clientId || !clientSecret) {
    throw new Error(
      "Missing Graph API credentials (GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET)",
    );
  }

  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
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
    throw new Error(`Failed to acquire Graph token: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  return data.access_token;
}

/**
 * Find a meeting by its join URL using Graph API.
 * GET /users/{userId}/onlineMeetings?$filter=JoinWebUrl eq '{joinUrl}'
 */
async function findMeetingByJoinUrl(token, userId, joinUrl) {
  // The JoinWebUrl filter requires the exact URL as stored by Graph.
  // We need to escape single quotes in the URL for the OData filter.
  const escapedUrl = joinUrl.replace(/'/g, "''");
  const graphUrl = `https://graph.microsoft.com/v1.0/users/${userId}/onlineMeetings?$filter=JoinWebUrl eq '${escapedUrl}'`;

  const response = await fetch(graphUrl, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });

  if (response.status === 404) {
    // Graph answers the JoinWebUrl filter with 404 ("3004: Meeting properties
    // are not found") once the organizer is disabled, even though the meeting
    // is still served by ID. Callers fall back to findMeetingById.
    return null;
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to find meeting: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  const meetings = data.value || [];

  if (meetings.length === 0) {
    return null;
  }

  return meetings[0];
}

/**
 * Get a meeting by the ID built from its join URL. Works for departed
 * (disabled) organizers, where the JoinWebUrl filter does not.
 * GET /users/{userId}/onlineMeetings/{meetingId}
 */
async function findMeetingById(token, userId, joinUrl) {
  const meetingId = meetingIdFromJoinUrl(joinUrl, userId);
  if (!meetingId) return null;

  const graphUrl = `https://graph.microsoft.com/v1.0/users/${userId}/onlineMeetings/${meetingId}`;
  const response = await fetch(graphUrl, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get meeting by ID: ${response.status} - ${errorText}`);
  }

  return response.json();
}

/**
 * List transcripts for a meeting.
 * GET /users/{userId}/onlineMeetings/{meetingId}/transcripts
 */
async function listTranscripts(token, userId, meetingId) {
  const graphUrl = `https://graph.microsoft.com/v1.0/users/${userId}/onlineMeetings/${meetingId}/transcripts`;

  const response = await fetch(graphUrl, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to list transcripts: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  return data.value || [];
}

app.http("TriggerProcessing", {
  methods: ["POST", "GET"],
  authLevel: "anonymous",
  extraOutputs: [queueOutput],
  handler: async (request, context) => {
    // Extract joinUrl from query string (GET/POST) or POST body
    let joinUrl = request.query.get("joinUrl");
    let transcriptId = request.query.get("transcriptId");
    let manualSubject = request.query.get("subject");

    if (!joinUrl && request.method === "POST") {
      try {
        const body = await request.json();
        joinUrl = body.joinUrl;
        transcriptId = transcriptId || body.transcriptId;
        manualSubject = manualSubject || body.subject;
      } catch {
        // Body might not be JSON
      }
    }
    manualSubject = cleanSubject(manualSubject);

    if (!joinUrl) {
      return createResponse(
        request,
        false,
        "Missing 'joinUrl' parameter. Provide a Teams meeting join URL.",
        400,
      );
    }

    // GET is non-destructive. Teams previews, Defender Safe Links, and other
    // URL scanners issue GETs against this endpoint - any of them could
    // silently trigger processing if GET enqueued. The confirmation form's
    // POST is the only path that enqueues.
    if (request.method === "GET") {
      structuredLog(context, "info", "Trigger confirmation viewed", {
        ...getRequestDiagnostics(request),
        joinUrl: joinUrl.substring(0, 80) + "...",
      });
      return generateConfirmationResponse(request);
    }

    structuredLog(context, "info", "Manual trigger requested", {
      ...getRequestDiagnostics(request),
      joinUrl: joinUrl.substring(0, 80) + "...",
      manualSubject: manualSubject || null,
    });

    // Step 1: Parse the join URL to extract organizer user ID
    const parsed = parseJoinUrl(joinUrl);
    if (parsed.error) {
      structuredLog(context, "error", "Failed to parse join URL", {
        error: parsed.error,
      });
      return createResponse(request, false, parsed.error, 400);
    }

    const { userId } = parsed;
    structuredLog(context, "info", "Extracted organizer from join URL", {
      userId,
    });

    try {
      // Step 2: Get Graph API token
      const token = await getGraphToken();

      // Step 3: Find the meeting by join URL
      let meeting = await findMeetingByJoinUrl(token, userId, joinUrl);
      if (!meeting) {
        meeting = await findMeetingById(token, userId, joinUrl);
        if (meeting) {
          structuredLog(context, "info", "Found meeting by ID after JoinWebUrl lookup missed (organizer likely disabled)", {
            userId,
          });
        }
      }
      if (!meeting) {
        structuredLog(context, "warn", "No meeting found for join URL", {
          userId,
        });
        return createResponse(
          request,
          false,
          "No meeting found for this join URL. The meeting may have been deleted or the URL may be incorrect.",
          404,
        );
      }

      const meetingId = meeting.id;
      // What the processor will use: Graph's subject wins, then the manual one.
      // Without either it falls back to an earlier run in Cosmos, which isn't known here.
      const subject = meeting.subject || manualSubject || "(no subject)";
      structuredLog(context, "info", "Found meeting", {
        meetingId,
        subject,
        graphSubject: !!meeting.subject,
      });

      // Step 4: List transcripts for this meeting
      const transcripts = await listTranscripts(token, userId, meetingId);
      if (transcripts.length === 0) {
        structuredLog(context, "warn", "No transcripts found for meeting", {
          meetingId,
          subject,
        });
        return createResponse(
          request,
          false,
          `No transcripts found for meeting "${subject}". Ensure recording/transcription was enabled.`,
          404,
          { subject },
        );
      }

      // Step 5: Queue the requested transcript, or every transcript from the
      // latest occurrence. Stopping and restarting transcription mid-meeting
      // produces several, and the webhook path processes each one, so the
      // manual path should too.
      const occurrence = transcriptId
        ? transcripts.filter((t) => t.id === transcriptId)
        : latestOccurrenceTranscripts(transcripts);
      if (occurrence.length === 0) {
        structuredLog(context, "warn", "Requested transcript not found for meeting", {
          meetingId,
          transcriptId,
        });
        return createResponse(
          request,
          false,
          `That transcript is no longer available for meeting "${subject}".`,
          404,
          { subject },
        );
      }
      const latestTranscript = occurrence[occurrence.length - 1];

      structuredLog(context, "info", "Queuing transcripts for processing", {
        userId,
        meetingId,
        transcriptIds: occurrence.map((t) => t.id),
        subject,
        transcriptCount: transcripts.length,
        createdDateTime: latestTranscript.createdDateTime,
      });

      const timestamp = new Date().toISOString();
      context.extraOutputs.set(
        queueOutput,
        occurrence.map((transcript) => ({
          userId,
          meetingId,
          transcriptId: transcript.id,
          skipSubjectFilter: true,
          manualTrigger: true,
          ...(manualSubject ? { subject: manualSubject } : {}),
          timestamp,
        })),
      );

      const queuedText =
        occurrence.length === 1 ? "Processing has been queued" : `Processing of ${occurrence.length} transcripts has been queued`;
      return createResponse(
        request,
        true,
        `${queuedText} for "${subject}". You'll receive a Teams notification when the dashboard is ready.`,
        202,
        { subject, transcriptCreated: latestTranscript.createdDateTime },
      );
    } catch (err) {
      structuredLog(context, "error", "Manual trigger failed", {
        error: err.message,
        stack: err.stack,
      });
      return createResponse(
        request,
        false,
        `Failed to process: ${err.message}`,
        500,
      );
    }
  },
});
