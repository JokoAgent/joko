import { describe, expect, it } from "vitest";
import { isFeishuTaskControls, readTaskSubmission, taskCardElements, taskSubmissionAnswers, type FeishuTaskControls } from "./task-card.js";

describe("Feishu task cards", () => {
  const options = [{ label: "Blue", value: "b" }, { label: "Red", value: "r" }];
  const card: FeishuTaskControls = {
    links: [{ label: "Site", url: "https://example.test/" }],
    actions: [{ name: "send", mode: "once", label: "Submit", form: "choices" },
      { name: "more", mode: "repeat", label: "More" }],
    forms: [{ name: "choices", fields: [
      { name: "comment", type: "input", label: "Comment" },
      { name: "accept", type: "checkbox", required: true, label: "Agreed" },
      { name: "color", type: "select", required: true, label: "Color", options },
      { name: "colors", type: "multiSelect", label: "Colors", options },
      { name: "owner", type: "person", label: "Owner" },
      { name: "people", type: "people", label: "Members" },
      { name: "start", type: "date", label: "Start" },
      { name: "at", type: "time", label: "Time" },
      { name: "end", type: "datetime", label: "End" }
    ] }]
  };
  const id = "b".repeat(48);
  const meta = { header: { event_id: "one" }, operator: { open_id: "ou_person" },
    context: { open_message_id: "om_msg", open_chat_id: "oc_chat" } };
  const name = "joko_form_" + id + "_2_0";
  const values = { joko_field_0_0: "Ready", joko_field_0_1: false, joko_field_0_2: "b", joko_field_0_3: ["b", "r"],
    joko_field_0_4: { open_id: "ou_1" }, joko_field_0_5: [{ open_id: "ou_2" }], joko_field_0_6: "2024-02-29",
    joko_field_0_7: "23:59", joko_field_0_8: "2025-01-03 02:01 +0800" };
  it("maps native fields and buttons to the issued form and disables a consumed action", () => {
    expect(isFeishuTaskControls(card)).toBe(true);
    const elements = taskCardElements(card, id, 2, ["send"]);
    const value = { id: "joko:task", cardId: id, revision: 2, button: 1 };
    expect(elements).toMatchObject([
      { tag: "button", behaviors: [{ type: "open_url", default_url: "https://example.test/" }] },
      { tag: "button", behaviors: [{ type: "callback", value }] },
      { tag: "form", elements: expect.arrayContaining([{ tag: "checker", name: "joko_field_0_1", required: true,
        checked: false, text: { tag: "plain_text", content: "Agreed" } },
        expect.objectContaining({ tag: "button", disabled: true, name, form_action_type: "submit" })]) }
    ]);
    const input = readTaskSubmission({ ...meta, action: { name, form_value: values } })!;
    expect(taskSubmissionAnswers(card, input)).toEqual({ action: "send", once: true,
      fields: { comment: "Ready", accept: false, color: "b", colors: ["b", "r"], owner: "ou_1", people: ["ou_2"],
        start: "2024-02-29", at: "23:59", end: "2025-01-03 02:01" } });
    expect(taskSubmissionAnswers(card, readTaskSubmission({ ...meta, action: { value } })!))
      .toEqual({ action: "more", once: false, fields: {} });
    expect(readTaskSubmission({ ...meta, action: { value, name } })).toBeUndefined();
    for (const bad of [{ unexpected: "text" }, { joko_field_0_2: "none" }, { joko_field_0_3: ["b", "b"] },
      { joko_field_0_5: ["a", "a"] }, { joko_field_0_6: "2023-02-29" }, { joko_field_0_7: "24:00" }, { joko_field_0_8: "later" }]) {
      expect(taskSubmissionAnswers(card, { ...input, fields: { ...values, ...bad } })).toBeUndefined();
    }
  });
  it("rejects foreign links, unbound forms, duplicate names and arbitrary native elements", () => {
    for (const url of ["https://user@example.test/", "file:///system", "http://example.test/"]) {
      expect(isFeishuTaskControls({ ...card, links: [{ label: "Site", url }] })).toBe(false);
    }
    expect(isFeishuTaskControls({ ...card, actions: [] })).toBe(false);
    expect(isFeishuTaskControls({ ...card, forms: [...card.forms, ...card.forms] })).toBe(false);
    expect(isFeishuTaskControls({ ...card, actions: [{ ...card.actions[0], behaviors: [] }] })).toBe(false);
  });
});
