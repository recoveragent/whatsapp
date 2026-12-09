import { describe, expect, it } from "vitest";
import { messageButtons, withMessageButtons } from "./message-buttons";

const plain = {
  node_type: "send_message" as const,
  config: { text: "Hi", next_node_key: "next" },
};

describe("message buttons", () => {
  it("reads a plain message as having no buttons", () => {
    expect(messageButtons(plain)).toEqual([]);
  });

  it("adding a quick reply turns the node into send_buttons and keeps the next step", () => {
    const out = withMessageButtons(plain, [{ kind: "quick_reply", label: "Yes" }]);
    expect(out).toEqual({
      node_type: "send_buttons",
      config: {
        text: "Hi",
        buttons: [{ reply_id: "btn_1", title: "Yes", next_node_key: "next" }],
      },
    });
  });

  it("gives new quick replies unique ids and an empty next step", () => {
    const qr = withMessageButtons(plain, [{ kind: "quick_reply", label: "Yes" }]);
    const out = withMessageButtons(qr, [
      ...messageButtons(qr),
      { kind: "quick_reply", label: "No" },
    ]);
    expect(out.config.buttons).toEqual([
      { reply_id: "btn_1", title: "Yes", next_node_key: "next" },
      { reply_id: "btn_2", title: "No", next_node_key: "" },
    ]);
  });

  it("keeps footer and reply timeout while staying quick reply", () => {
    const node = {
      node_type: "send_buttons" as const,
      config: {
        text: "Pick",
        footer_text: "foot",
        reply_timeout_minutes: 30,
        buttons: [{ reply_id: "a", title: "A", next_node_key: "x" }],
      },
    };
    const out = withMessageButtons(node, [
      { ...messageButtons(node)[0], label: "A2" },
    ]);
    expect(out.config).toMatchObject({
      footer_text: "foot",
      reply_timeout_minutes: 30,
      buttons: [{ reply_id: "a", title: "A2", next_node_key: "x" }],
    });
  });

  it("switching the only quick reply to a URL button makes a send_message with a CTA", () => {
    const node = {
      node_type: "send_buttons" as const,
      config: {
        text: "Visit",
        buttons: [{ reply_id: "a", title: "Shop", next_node_key: "x" }],
      },
    };
    const out = withMessageButtons(node, [
      { kind: "url", label: "Shop", url: "https://example.com" },
    ]);
    expect(out).toEqual({
      node_type: "send_message",
      config: {
        text: "Visit",
        cta_label: "Shop",
        cta_url: "https://example.com",
        next_node_key: "x",
      },
    });
    expect(messageButtons(out)).toEqual([
      { kind: "url", label: "Shop", url: "https://example.com" },
    ]);
  });

  it("removing every button goes back to a plain message", () => {
    const url = withMessageButtons(plain, [{ kind: "url", label: "Go", url: "" }]);
    expect(withMessageButtons(url, [])).toEqual(plain);
  });
});
