import type { MessagingAddress, MessagingInboundInteraction } from "../types.js";
import type { DingTalkCallbackUpdate } from "./model.js";

export const DINGTALK_CARD_TOPIC = "/v1.0/card/instances/callback";
export const DINGTALK_AI_TEMPLATE = "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema";

const CARD_LIMIT = 5_000;
// In the densest reply every second character is a soft line break.
export const SAFE_CARD_HEAD_LENGTH = Math.floor(CARD_LIMIT * 2 / 3);

/** Preserve literal fences and table rows when the card renderer joins soft line breaks. */
function normalizedCardMarkdown(text: string): string {
  const lines: string[] = [];
  let fence = "";
  const block = /^\s*(?:$|[-+*>|]\s*|#{1,6}\s|\d+[.)]\s|`{3,}|~{3,})/u;
  for (const line of text.trim().replace(/\r\n?/gu, "\n").split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    const previous = lines.at(-1);
    if (!fence && previous?.trim() && line.trim()
      && ((!block.test(previous) && !block.test(line)) || previous.trimStart().startsWith("|") !== line.trimStart().startsWith("|"))) {
      lines.push("");
    }
    if (marker && (!fence || marker.startsWith(fence))) fence = fence ? "" : marker;
    lines.push(line);
  }
  return lines.join("\n");
}

export function fitsReplyCard(text: string): boolean {
  return text.length <= SAFE_CARD_HEAD_LENGTH || normalizedCardMarkdown(text).length <= CARD_LIMIT;
}

export function cardMarkdown(text: string): string {
  const normalized = normalizedCardMarkdown(text);
  return normalized.length <= CARD_LIMIT ? normalized : text;
}

export function aiParams(text: string, flowStatus: "1" | "2" | "3" | "5") {
  return {
    flowStatus, msgContent: text, staticMsgContent: "",
    sys_full_json_obj: JSON.stringify({ order: ["msgContent"] }),
    config: JSON.stringify({ autoLayout: true })
  };
}

export const DINGTALK_QUESTION_TEMPLATE = "c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema";
export const QUESTION_TRACK = /^joko_q_([A-Za-z0-9_-]{1,48})$/u;

export type DingTalkQuestionLookup = (
  deliveryId: string, messageId: string, actor: string
) => { readonly address: MessagingAddress; readonly actions: readonly string[] } | undefined;

export function questionParams(deliveryId: string, text: string, buttons: readonly { readonly label: string }[]) {
  const title = Array.from(text.split("\n", 1)[0]!.trim()).slice(0, 100).join("");
  return {
    question_id: `q_${deliveryId}`,
    question_title: title,
    question_desc: text,
    card_status: "pending",
    form_btn_text: "Submit / 提交",
    selected_text: "",
    selected_values: "[]",
    form: JSON.stringify({ fields: [{
      type: "CHECKBOX_GROUP", name: "choice", label: title, required: true,
      options: buttons.map(({ label }, i) => ({ value: String(i), text: label.trim() }))
    }] })
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { value = JSON.parse(value) as unknown; } catch { return undefined; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Only the delivery receipt can supply the lane and opaque action. A callback
// cannot claim ownership, redirect a reply or select an unadvertised action.
export function questionCallback(
  update: DingTalkCallbackUpdate,
  requestId: string,
  now: number,
  owner: string,
  lookup: DingTalkQuestionLookup
): MessagingInboundInteraction | undefined {
  const data = object(update.payload);
  const messageId = data?.["outTrackId"];
  const actor = data?.["userId"];
  if (typeof messageId !== "string" || typeof actor !== "string" || !actor.trim() || actor.length > 512) return;
  const deliveryId = QUESTION_TRACK.exec(messageId)?.[1];
  if (!deliveryId) return;
  const content = object(data?.["content"]) ?? object(data?.["value"]);
  const privateData = object(content?.["cardPrivateData"]) ?? object(data?.["cardPrivateData"]);
  const actions = privateData?.["actionIds"];
  const questionId = `q_${deliveryId}`;
  if (actions !== undefined && (!Array.isArray(actions) || actions.some(id => id !== questionId))) return;
  const params = object(privateData?.["params"]) ?? object(content?.["params"]);
  if (!params || params["user_cancel"] === true || params["user_cancel"] === "true"
    || params["question_id"] !== undefined && params["question_id"] !== questionId) return;
  const choice = object(params["form"])?.["choice"];
  const values = object(choice)?.["value"] ?? choice;
  const item: unknown = Array.isArray(values) ? values.length === 1 ? values[0] : undefined : values;
  const index = object(item)?.["value"] ?? item;
  if ((typeof index !== "number" && typeof index !== "string") || !/^(?:0|[1-9]\d?)$/u.test(String(index))) return;
  const sent = lookup(deliveryId, messageId, actor);
  const actionValue = sent?.actions[Number(index)];
  if (!sent || !actionValue) return;
  return {
    kind: "interaction", address: sent.address, messageId, interactionId: update.callbackMessageId,
    providerRequestIds: [requestId], actionValue, occurredAt: now,
    speaker: { providerUserId: actor, displayName: actor, username: null, isBot: false, isOwner: actor === owner }
  };
}
