// Reading the channel-identity card out of a chat session, and turning it into
// the input `agentTask.creationIntent.confirm` expects.
//
// Why the CLI needs this at all: creating a channel is a conversation that ends
// with one card — what the channel is called, and how often it updates.
// Confirming that card is NOT another chat message; it is a separate API call
// that stores the settled plan, after which the server builds the channel from
// the issue the user just approved. A CLI that can only send chat messages gets
// the user all the way to that card and then strands them there.
//
// The card is carried by the `askUser` tool in an assistant message. Three
// shapes turn up in a session's messages, and all three are the same card:
//   - `{type:"tool-invoke_ext", input:{name:"askUser",…}, output:{…}}` — how it
//     arrives today; the assistant reaches tools through a gateway call;
//   - `{type:"tool-askUser"}` — the card as its own top-level tool part;
//   - `{type:"dynamic-tool", toolName:"askUser"}`.
// The tool was called `collectReqs` before; older sessions still say that.

const ASK_USER_TOOL_NAMES = new Set(["askUser", "collectReqs"]);
const ASK_USER_PART_TYPES = new Set(["tool-askUser", "tool-collectReqs"]);
const EXT_GATEWAY_PART_TYPES = new Set(["tool-invoke_ext", "tool-invoke_ext_async"]);

/** Same folding the backend uses to compare a cadence value against its options. */
function foldChoice(value) {
  return String(value).normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function isAskUserPart(part) {
  if (!part || typeof part !== "object") return false;
  if (ASK_USER_PART_TYPES.has(part.type)) return true;
  if (EXT_GATEWAY_PART_TYPES.has(part.type)) {
    return ASK_USER_TOOL_NAMES.has(part.input?.name);
  }
  return (
    (part.type === "tool-call" || part.type === "dynamic-tool") &&
    ASK_USER_TOOL_NAMES.has(part.toolName)
  );
}

// Only the tool's `output` is usable. It carries the card id — half the identity
// of a settled plan — and it is where the cadence presets have been resolved;
// the model's own arguments hold an unresolved reference to them instead.
function readCardPayload(part) {
  const raw = part.output;
  if (!raw || typeof raw !== "object") return null;
  let steps = raw.steps;
  if (typeof steps === "string") {
    try {
      steps = JSON.parse(steps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(steps) || typeof raw.id !== "string" || !raw.id) return null;
  return { id: raw.id, steps };
}

function readIdentityStep(steps) {
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const identity = step.channelIdentity;
    if (!identity || typeof identity !== "object") continue;
    if (typeof identity.suggestedTitle !== "string") continue;
    if (!identity.cadence || typeof identity.cadence !== "object") continue;
    return identity;
  }
  return null;
}

/**
 * The newest channel-identity card in this session's messages.
 *
 * Newest wins: the user can go back and change their mind, which makes the
 * agent show a fresh card; the older ones are history.
 *
 * @returns {{cardId: string, identity: object} | null}
 */
export function findChannelIdentityCard(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i]?.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      if (!isAskUserPart(part)) continue;
      const payload = readCardPayload(part);
      if (!payload) continue;
      const identity = readIdentityStep(payload.steps);
      if (identity) return { cardId: payload.id, identity };
    }
  }
  return null;
}

/** Hours east of UTC, in the range the backend accepts. */
export function localTimeZoneOffset() {
  const offset = -new Date().getTimezoneOffset() / 60;
  if (!Number.isFinite(offset)) return 0;
  return Math.min(14, Math.max(-12, Math.trunc(Math.round(offset))));
}

/**
 * The settled plan to submit, built from the card plus whatever the user chose
 * to override.
 *
 * Leaving an override out means "your suggestion is fine" — the card's own
 * values are used. Neither the name nor the cadence may end up empty; there is
 * nothing downstream that can fill them in.
 *
 * `schedule` rides along only when the chosen cadence is still one of the
 * card's presets: presets carry a machine-readable schedule, a cadence the user
 * typed themselves does not, and inventing one would have the channel produce
 * at a time nobody asked for.
 */
export function buildIdentityConfirmInput({ identity, cardId, sessionId, name, cadence }) {
  const options = Array.isArray(identity.cadence.options) ? identity.cadence.options : [];
  const chosenCadence = (cadence ?? "").trim() || identity.cadence.value;
  const chosenName = (name ?? "").trim() || identity.suggestedTitle;
  if (!chosenName) {
    throw new Error("The card carries no channel name and none was given — pass --name.");
  }
  if (!chosenCadence) {
    throw new Error("The card carries no update cadence and none was given — pass --cadence.");
  }
  // The "value belongs to options" contract is how the backend and the web card
  // both read this row; a value sitting outside the list reads as unanswered.
  const cadenceItem = {
    ...identity.cadence,
    value: chosenCadence,
    options: options.includes(chosenCadence) ? options : [...options, chosenCadence],
  };
  const scheduleOptions = Array.isArray(identity.cadence.scheduleOptions)
    ? identity.cadence.scheduleOptions
    : [];
  const preset = scheduleOptions.find(
    (option) => option && foldChoice(option.value) === foldChoice(chosenCadence),
  );

  return {
    chatSessionId: sessionId,
    confirmCardId: cardId,
    channelName: chosenName,
    config: [cadenceItem],
    locale: identity.locale,
    timeZoneOffset: localTimeZoneOffset(),
    ...(identity.firstIssueGrainId ? { firstIssueGrainId: identity.firstIssueGrainId } : {}),
    ...(preset?.schedule ? { schedule: preset.schedule } : {}),
  };
}

/** What the card offers, for printing before confirming. */
export function describeIdentityCard({ cardId, identity }) {
  return {
    cardId,
    suggestedName: identity.suggestedTitle,
    cadence: {
      question: identity.cadence.label ?? "",
      suggested: identity.cadence.value,
      options: identity.cadence.options ?? [],
    },
    locale: identity.locale ?? null,
    firstIssueGrainId: identity.firstIssueGrainId ?? null,
    pendingMoreChannels: identity.pendingMoreChannels ?? [],
  };
}
