/**
 * Buttons on the "Send message" node.
 *
 * The editor shows one "Send message" node with an optional list of
 * buttons, like the template editor. Under the hood it is stored as one
 * of two engine node types, because WhatsApp sends them differently:
 *
 *   - no buttons, or one URL button  → `send_message`
 *     (`cta_label` / `cta_url` carry the URL button)
 *   - up to 3 quick-reply buttons    → `send_buttons`
 *     (the run waits for a tap and branches per button)
 *
 * WhatsApp interactive messages can't mix the two kinds, so a URL
 * button is always the only button.
 */
import type { BuilderNode, NodeType } from "./shared";

export type MessageButtonKind = "quick_reply" | "url";

export interface MessageButton {
  kind: MessageButtonKind;
  /** Button text (quick reply title or URL button label). */
  label: string;
  /** Quick reply: id the tap reports back. */
  reply_id?: string;
  /** Quick reply: where the flow goes when this button is tapped. */
  next_node_key?: string;
  /** URL button: the link it opens. */
  url?: string;
}

export const MAX_QUICK_REPLY_BUTTONS = 3;

type NodeShape = Pick<BuilderNode, "node_type" | "config">;

export function isMessageNode(type: NodeType): boolean {
  return type === "send_message" || type === "send_buttons";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** The buttons a message node currently has, in editor form. */
export function messageButtons(node: NodeShape): MessageButton[] {
  const cfg = node.config;
  if (node.node_type === "send_buttons") {
    const buttons = Array.isArray(cfg.buttons)
      ? (cfg.buttons as Array<Record<string, unknown>>)
      : [];
    return buttons.map((b) => ({
      kind: "quick_reply",
      label: str(b.title),
      reply_id: str(b.reply_id),
      next_node_key: str(b.next_node_key),
    }));
  }
  if ("cta_label" in cfg || "cta_url" in cfg) {
    return [{ kind: "url", label: str(cfg.cta_label), url: str(cfg.cta_url) }];
  }
  return [];
}

function uniqueReplyId(taken: Set<string>): string {
  let i = 1;
  while (taken.has(`btn_${i}`)) i += 1;
  const id = `btn_${i}`;
  taken.add(id);
  return id;
}

/**
 * Turns an edited button list back into a node type + config. Keeps
 * the message text, carries the "next step" across conversions (the
 * plain message's next step becomes the first button's, and back), and
 * keeps quick-reply extras such as the footer and reply timeout while
 * the node stays a quick-reply node.
 */
export function withMessageButtons(
  node: NodeShape,
  buttons: MessageButton[],
): NodeShape {
  const cfg = node.config;
  const text = str(cfg.text);
  const currentNext =
    node.node_type === "send_buttons"
      ? str(
          (Array.isArray(cfg.buttons)
            ? (cfg.buttons as Array<Record<string, unknown>>)[0]
            : undefined
          )?.next_node_key,
        )
      : str(cfg.next_node_key);

  const url = buttons.find((b) => b.kind === "url");
  if (url) {
    return {
      node_type: "send_message",
      config: {
        text,
        cta_label: url.label,
        cta_url: url.url ?? "",
        next_node_key: currentNext,
      },
    };
  }

  if (buttons.length === 0) {
    return {
      node_type: "send_message",
      config: { text, next_node_key: currentNext },
    };
  }

  const taken = new Set(
    buttons.map((b) => b.reply_id).filter((id): id is string => !!id),
  );
  const seen = new Set<string>();
  const rows = buttons.slice(0, MAX_QUICK_REPLY_BUTTONS).map((b, i) => {
    let replyId = b.reply_id ?? "";
    if (!replyId || seen.has(replyId)) replyId = uniqueReplyId(taken);
    seen.add(replyId);
    return {
      reply_id: replyId,
      title: b.label,
      next_node_key: b.next_node_key ?? (i === 0 ? currentNext : ""),
    };
  });

  const base =
    node.node_type === "send_buttons"
      ? { ...cfg }
      : ({} as Record<string, unknown>);
  delete base.next_node_key;
  delete base.cta_label;
  delete base.cta_url;
  return {
    node_type: "send_buttons",
    config: { ...base, text, buttons: rows },
  };
}
