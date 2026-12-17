#!/usr/bin/env node

/**
 * Send Teams Notification via Logic App
 *
 * Sends private messages to verified SSW meeting participants via Azure Logic App.
 * Logic App uses Flow bot to send individual messages.
 *
 * Usage:
 *   node send-teams-notification.js
 *
 * Required Environment Variables:
 *   LOGIC_APP_URL         - Logic App HTTP trigger URL
 *   DASHBOARD_URL         - The deployed dashboard URL
 *
 * Optional:
 *   MEETING_SUBJECT       - Meeting subject for the message
 *   PROJECT_NAME          - Project name
 *   PARTICIPANTS_JSON     - JSON array of participants [{userId}]
 *   NOTIFICATION_TYPE     - "started", "completed", or "failed"
 *   PASSWORD_PROTECTED    - "true" when the dashboard requires a password
 *   DASHBOARD_PASSWORD    - Password for a protected dashboard
 *
 * Output (JSON to stdout):
 *   Success: {"success": true, "recipientCount": N}
 *   Error: {"error": true, "message": "..."}
 */

const { log } = require("../lib/logger");
const { getGraphToken } = require("./downloadTranscript");
const { filterSswNotificationRecipients } = require("../azure-function/src/lib/sswNotificationRecipients");

const CONFIG = {
  logicAppUrl: process.env.LOGIC_APP_URL,
  dashboardUrl: process.env.DASHBOARD_URL,
  meetingSubject: process.env.MEETING_SUBJECT || "Untitled Meeting",
  projectName: process.env.PROJECT_NAME || "General Project",
  participantsJson: process.env.PARTICIPANTS_JSON,
  notificationType: process.env.NOTIFICATION_TYPE || "completed", // "started", "completed", "failed", "cancelled", or "skipped"
  cancelUrl: process.env.CANCEL_URL, // URL to cancel processing (for "started" notifications)
  executionId: process.env.JOB_EXECUTION_ID, // Execution ID for tracking
  triggerUrl: process.env.TRIGGER_URL, // URL to manually trigger processing (for "skipped" notifications)
  restartUrl: process.env.RESTART_URL, // URL to restart processing (for "cancelled" and "failed" notifications)
  meetingDuration: process.env.MEETING_DURATION || null, // Pre-formatted duration string (e.g. "23 min", "1 hr 32 min")
  passwordProtected: process.env.PASSWORD_PROTECTED === "true",
  dashboardPassword: process.env.DASHBOARD_PASSWORD || "",
};

function outputResult(result) {
  console.log(JSON.stringify(result));
}

function parseParticipants() {
  if (!CONFIG.participantsJson) {
    return [];
  }
  try {
    const participants = JSON.parse(CONFIG.participantsJson);
    if (!Array.isArray(participants)) {
      log("warn", "PARTICIPANTS_JSON is not an array, ignoring");
      return [];
    }
    // Filter to only include participants with userId
    return participants.filter((p) => p && p.userId);
  } catch (error) {
    log("warn", "Failed to parse PARTICIPANTS_JSON", { error: error.message });
    return [];
  }
}

async function sendViaLogicApp(candidates) {
  const participants = await filterSswNotificationRecipients(candidates, getGraphToken);
  if (participants.length === 0) {
    // Nobody would learn the password, so this must not pass as a successful run.
    if (CONFIG.notificationType === "completed" && CONFIG.passwordProtected) {
      throw new Error("Password-protected dashboard has no verified SSW recipients");
    }
    log("warn", "No verified SSW recipients, skipping notification");
    return { success: true, recipientCount: 0, skipped: true };
  }

  const payload = {
    notificationType: CONFIG.notificationType,
    dashboardUrl: CONFIG.dashboardUrl,
    projectName: CONFIG.projectName,
    meetingSubject: CONFIG.meetingSubject,
    participants: participants,
    meetingDuration: CONFIG.meetingDuration,
  };

  if (CONFIG.notificationType === "completed" && CONFIG.passwordProtected) {
    payload.passwordProtected = true;
    payload.dashboardPassword = CONFIG.dashboardPassword;
  }

  // Include cancelUrl for "started" notifications (allows user to cancel processing)
  if (CONFIG.notificationType === "started" && CONFIG.cancelUrl) {
    payload.cancelUrl = CONFIG.cancelUrl;
    payload.executionId = CONFIG.executionId;
    log("debug", "Including cancel URL in notification", {
      cancelUrl: CONFIG.cancelUrl,
      executionId: CONFIG.executionId,
    });
  }

  // Include triggerUrl for "skipped" notifications (allows user to process anyway)
  if (CONFIG.notificationType === "skipped" && CONFIG.triggerUrl) {
    payload.triggerUrl = CONFIG.triggerUrl;
    log("debug", "Including trigger URL in notification", {
      triggerUrl: CONFIG.triggerUrl,
    });
  }

  // Include restartUrl for "cancelled" and "failed" notifications
  // (allows any participant to re-run the pipeline for the same meeting)
  if (
    (CONFIG.notificationType === "cancelled" ||
      CONFIG.notificationType === "failed") &&
    CONFIG.restartUrl
  ) {
    payload.restartUrl = CONFIG.restartUrl;
    payload.executionId = CONFIG.executionId;
    log("debug", "Including restart URL in notification", {
      restartUrl: CONFIG.restartUrl,
      executionId: CONFIG.executionId,
    });
  }

  const response = await fetch(CONFIG.logicAppUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Logic App failed: ${response.status} - ${errorText}`);
  }

  log(
    "info",
    `Logic App notification (${CONFIG.notificationType}) sent successfully`,
    {
      recipientCount: participants.length,
      notificationType: CONFIG.notificationType,
      hasCancelUrl: !!payload.cancelUrl,
    },
  );
  return { success: true, recipientCount: participants.length };
}

async function main() {
  try {
    validateRequiredConfig(CONFIG);

    outputResult(await sendViaLogicApp(parseParticipants()));
    process.exit(0);
  } catch (error) {
    log("error", error.message, { stack: error.stack });
    outputResult({ error: true, message: error.message });
    process.exit(1);
  }
}

function validateRequiredConfig(config) {
  if (!config.logicAppUrl) {
    throw new Error("LOGIC_APP_URL is required");
  }
  // DASHBOARD_URL is only required for "completed" notifications
  if (config.notificationType === "completed" && !config.dashboardUrl) {
    throw new Error("DASHBOARD_URL is required for completed notifications");
  }
  if (
    config.notificationType === "completed" &&
    config.passwordProtected &&
    !String(config.dashboardPassword || "").trim()
  ) {
    throw new Error("DASHBOARD_PASSWORD is required for password-protected completed notifications");
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  sendViaLogicApp,
  parseParticipants,
  validateRequiredConfig,
  CONFIG,
};
