const SSW_TENANT_ID = "ac2f7c34-b935-48e9-abdc-11e5d4fcb2b0";
const SSW_EMAIL_DOMAINS = new Set(["ssw.com.au", "ssw.fr"]);
const MAX_ATTEMPTS = 3;
const DIRECTORY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function hasSswEmail(address) {
  if (typeof address !== "string") return false;
  const [local, domain, ...extra] = address.trim().toLowerCase().split("@");
  return Boolean(local && extra.length === 0 && SSW_EMAIL_DOMAINS.has(domain));
}

async function fetchWithRetry(url, options) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) throw error;
    }
    const transient = !response || response.status === 429 || response.status >= 500;
    if (!transient || attempt === MAX_ATTEMPTS) return response;
    const retryAfterMs = Number(response?.headers.get("Retry-After")) * 1000;
    const delayMs = retryAfterMs > 0 ? Math.min(retryAfterMs, 10_000) : 500 * attempt;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

async function isSswAccount(token, userId) {
  const response = await fetchWithRetry(
    `https://graph.microsoft.com/v1.0/users/${userId}?$select=id,userType,accountEnabled,mail,userPrincipalName`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(`SSW recipient lookup failed: Graph HTTP ${response.status}`);
  }
  const user = await response.json();
  return (
    user.id?.toLowerCase() === userId &&
    user.userType === "Member" &&
    user.accountEnabled === true &&
    (hasSswEmail(user.mail) || hasSswEmail(user.userPrincipalName))
  );
}

async function filterSswNotificationRecipients(participants, getToken) {
  const candidates = new Map();
  for (const participant of participants) {
    if (
      typeof participant?.userId !== "string" ||
      !DIRECTORY_ID.test(participant.userId) ||
      participant.userIdentityType === "anonymousGuest"
    ) {
      continue;
    }
    candidates.set(participant.userId.toLowerCase(), participant);
  }
  if (candidates.size === 0) return [];
  if (process.env.GRAPH_TENANT_ID?.toLowerCase() !== SSW_TENANT_ID) {
    throw new Error("SSW recipient lookup requires the SSW Graph tenant");
  }

  const token = await getToken();
  const ids = [...candidates.keys()];
  const recipients = [];
  let firstLookupError;
  // Limit parallel lookups and handle each recipient's result independently.
  for (let offset = 0; offset < ids.length; offset += 8) {
    const batch = ids.slice(offset, offset + 8);
    const verified = await Promise.allSettled(batch.map((id) => isSswAccount(token, id)));
    for (const [index, id] of batch.entries()) {
      const result = verified[index];
      if (result.status === "rejected") {
        firstLookupError ??= result.reason;
        console.warn("Skipping recipient after SSW directory lookup failed", {
          userId: id,
          error: String(result.reason),
        });
      } else if (result.value) {
        recipients.push(candidates.get(id));
      }
    }
  }
  if (recipients.length === 0 && firstLookupError) throw firstLookupError;
  return recipients;
}

module.exports = { filterSswNotificationRecipients, SSW_TENANT_ID };
