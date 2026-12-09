import { describe, it, expect } from "vitest";
import { validateFlowForActivation, reachableFromEntry } from "./validate";

const validFlow = {
  name: "Welcome",
  trigger_type: "keyword" as const,
  trigger_config: { keywords: ["support"] },
  entry_node_id: "start",
};

const validNodes = [
  { node_key: "start", node_type: "start", config: { next_node_key: "menu" } },
  {
    node_key: "menu",
    node_type: "send_buttons",
    config: {
      text: "How can we help?",
      buttons: [
        { reply_id: "a", title: "A", next_node_key: "ho" },
        { reply_id: "b", title: "B", next_node_key: "ho" },
      ],
    },
  },
  { node_key: "ho", node_type: "handoff", config: {} },
];

describe("validateFlowForActivation — happy path", () => {
  it("produces no issues on a well-formed flow", () => {
    expect(validateFlowForActivation(validFlow, validNodes)).toEqual([]);
  });
});

describe("validateFlowForActivation — flow-level", () => {
  it("flags empty name", () => {
    expect(
      validateFlowForActivation({ ...validFlow, name: "" }, validNodes),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: "flow", field: "name" }),
      ]),
    );
  });

  it("flags whitespace-only name", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, name: "   " },
      validNodes,
    );
    expect(issues.some((i) => i.field === "name")).toBe(true);
  });

  it("flags missing entry_node_id", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: null },
      validNodes,
    );
    expect(issues.some((i) => i.field === "entry_node_id")).toBe(true);
  });

  it("flags entry_node_id that doesn't exist in nodes", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "ghost" },
      validNodes,
    );
    expect(
      issues.some(
        (i) =>
          i.field === "entry_node_id" &&
          i.message.includes('"ghost"'),
      ),
    ).toBe(true);
  });

  it("accepts shipment branches instead of a single entry node", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        trigger_type: "shopify_order_fulfilled",
        trigger_config: {
          payment_status: "any",
          shipment_statuses: ["confirmed", "in_transit"],
          shipment_routes: { confirmed: "a", in_transit: "b" },
        },
        entry_node_id: null,
      },
      [
        { node_key: "a", node_type: "end", config: {} },
        { node_key: "b", node_type: "end", config: {} },
      ],
    );
    expect(issues.filter((i) => i.severity === "error")).toHaveLength(0);
  });

  it("flags a shipment status with no connected node", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        trigger_type: "shopify_order_fulfilled",
        trigger_config: {
          payment_status: "any",
          shipment_statuses: ["confirmed", "in_transit"],
          shipment_routes: { confirmed: "a" },
        },
        entry_node_id: "a",
      },
      [{ node_key: "a", node_type: "end", config: {} }],
    );
    expect(
      issues.some((i) => i.message.includes("Connect a node for In transit")),
    ).toBe(true);
  });

  it("flags empty node list", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: null },
      [],
    );
    expect(
      issues.some((i) => i.message.includes("at least one node")),
    ).toBe(true);
  });

  it("flags duplicate node_key", () => {
    const dupes = [
      { node_key: "a", node_type: "start", config: { next_node_key: "b" } },
      { node_key: "a", node_type: "end", config: {} },
      { node_key: "b", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "a" },
      dupes,
    );
    expect(
      issues.some(
        (i) =>
          i.message.includes("Duplicate node_key") &&
          i.node_key === "a",
      ),
    ).toBe(true);
  });
});

describe("validateFlowForActivation — trigger", () => {
  it("flags keyword trigger with no keywords", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        trigger_config: { keywords: [] },
      },
      validNodes,
    );
    expect(
      issues.some(
        (i) =>
          i.scope === "trigger" &&
          i.message.includes("at least one keyword"),
      ),
    ).toBe(true);
  });

  it("flags keyword trigger missing keywords field entirely", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, trigger_config: {} },
      validNodes,
    );
    expect(issues.some((i) => i.scope === "trigger")).toBe(true);
  });

  it("warns when keywords contain blanks", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        trigger_config: { keywords: ["support", "", " "] },
      },
      validNodes,
    );
    expect(
      issues.some(
        (i) =>
          i.scope === "trigger" &&
          i.severity === "warning" &&
          i.message.includes("blank"),
      ),
    ).toBe(true);
  });

  it("first_inbound_message trigger needs no config", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        trigger_type: "first_inbound_message",
        trigger_config: {},
      },
      validNodes,
    );
    expect(issues.filter((i) => i.scope === "trigger")).toEqual([]);
  });
});

describe("validateFlowForActivation — exit conditions", () => {
  it("accepts empty exit_config", () => {
    const issues = validateFlowForActivation(
      { ...validFlow, exit_config: { conditions: [] } },
      validNodes,
    );
    expect(issues.some((i) => i.field?.startsWith("exit_config"))).toBe(false);
  });

  it("flags tag_added without a tag", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        exit_config: {
          conditions: [{ id: "1", type: "tag_added" }],
        },
      },
      validNodes,
    );
    expect(
      issues.some(
        (i) =>
          i.severity === "error" &&
          i.field?.includes("tag_id") &&
          i.message.includes("tag"),
      ),
    ).toBe(true);
  });

  it("flags deal_stage without a stage", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        exit_config: {
          conditions: [{ id: "1", type: "deal_stage", pipeline_id: "p1" }],
        },
      },
      validNodes,
    );
    expect(
      issues.some((i) => i.field?.includes("stage_id") && i.severity === "error"),
    ).toBe(true);
  });

  it("flags keyword without keywords", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        exit_config: {
          conditions: [{ id: "1", type: "keyword", keywords: [] }],
        },
      },
      validNodes,
    );
    expect(
      issues.some((i) => i.field?.includes("keywords") && i.severity === "error"),
    ).toBe(true);
  });

  it("allows another_flow and conversation_assigned with no extra fields", () => {
    const issues = validateFlowForActivation(
      {
        ...validFlow,
        exit_config: {
          conditions: [
            { id: "1", type: "another_flow" },
            { id: "2", type: "conversation_assigned" },
          ],
        },
      },
      validNodes,
    );
    expect(issues.some((i) => i.field?.startsWith("exit_config"))).toBe(false);
  });
});

describe("validateFlowForActivation — nodes", () => {
  it("validates URL CTA fields together", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "m" } },
      { node_key: "m", node_type: "send_message", config: { text: "Visit us", cta_label: "Open", cta_url: "https://example.com", next_node_key: "h" } },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const check = (config: Record<string, string>) => validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes.map(n => n.node_key === "m" ? { ...n, config: { ...n.config, ...config } } : n),
    );
    expect(check({}).filter(i => i.field?.startsWith("cta_"))).toHaveLength(0);
    expect(check({ cta_url: "http://example.com" }).some(i => i.field === "cta_url")).toBe(true);
    expect(check({ cta_label: "" }).some(i => i.field === "cta_label")).toBe(true);
    expect(check({ cta_label: "x".repeat(21) }).some(i => i.field === "cta_label")).toBe(true);
  });

  it("flags send_buttons without text", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          buttons: [{ reply_id: "x", title: "X", next_node_key: "h" }],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some((i) => i.node_key === "b" && i.field === "text"),
    ).toBe(true);
  });

  it("flags a footer over WhatsApp's 60-char limit", () => {
    const nodes = validNodes.map((n) =>
      n.node_key === "menu"
        ? { ...n, config: { ...n.config, footer_text: "x".repeat(61) } }
        : n,
    );
    const issues = validateFlowForActivation(validFlow, nodes);
    expect(
      issues.some((i) => i.node_key === "menu" && i.field === "footer_text"),
    ).toBe(true);

    const ok = validNodes.map((n) =>
      n.node_key === "menu"
        ? { ...n, config: { ...n.config, footer_text: "x".repeat(60) } }
        : n,
    );
    expect(
      validateFlowForActivation(validFlow, ok).some(
        (i) => i.field === "footer_text",
      ),
    ).toBe(false);
  });

  it("flags send_buttons with zero buttons", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: { text: "Hi", buttons: [] },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "b" &&
          i.field === "buttons" &&
          i.message.includes("at least one"),
      ),
    ).toBe(true);
  });

  it("flags send_buttons with more than 3 buttons (Meta limit)", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          text: "Hi",
          buttons: [
            { reply_id: "1", title: "1", next_node_key: "h" },
            { reply_id: "2", title: "2", next_node_key: "h" },
            { reply_id: "3", title: "3", next_node_key: "h" },
            { reply_id: "4", title: "4", next_node_key: "h" },
          ],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "b" &&
          i.field === "buttons" &&
          i.message.includes("at most 3"),
      ),
    ).toBe(true);
  });

  it("flags button title over 20 chars", () => {
    const longTitle = "x".repeat(21);
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          text: "Hi",
          buttons: [
            { reply_id: "1", title: longTitle, next_node_key: "h" },
          ],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "b" &&
          i.field === "buttons.0.title" &&
          i.message.includes("over 20"),
      ),
    ).toBe(true);
  });

  it("flags button pointing at non-existent next node", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          text: "Hi",
          buttons: [
            { reply_id: "1", title: "Go", next_node_key: "ghost" },
          ],
        },
      },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.field === "buttons.0.next_node_key" &&
          i.message.includes("ghost"),
      ),
    ).toBe(true);
  });

  it("flags duplicate button reply_ids", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          text: "Hi",
          buttons: [
            { reply_id: "x", title: "X1", next_node_key: "h" },
            { reply_id: "x", title: "X2", next_node_key: "h" },
          ],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some((i) => i.message.includes("Duplicate button reply id")),
    ).toBe(true);
  });

  it("flags send_list with more than 10 rows total", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({
      reply_id: `r${i}`,
      title: `Row ${i}`,
      next_node_key: "h",
    }));
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "l" } },
      {
        node_key: "l",
        node_type: "send_list",
        config: {
          text: "Pick",
          button_label: "Pick",
          sections: [{ rows: eleven }],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "l" &&
          i.field === "sections" &&
          i.message.includes("at most 10"),
      ),
    ).toBe(true);
  });

  it("flags list row title over 24 chars", () => {
    const longTitle = "x".repeat(25);
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "l" } },
      {
        node_key: "l",
        node_type: "send_list",
        config: {
          text: "Pick",
          button_label: "Pick",
          sections: [
            {
              rows: [
                {
                  reply_id: "x",
                  title: longTitle,
                  next_node_key: "h",
                },
              ],
            },
          ],
        },
      },
      { node_key: "h", node_type: "handoff", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some((i) => i.message.includes("exceeds 24 chars")),
    ).toBe(true);
  });

  it("warns about unreachable nodes", () => {
    const nodes = [
      { node_key: "s", node_type: "start", config: { next_node_key: "h" } },
      { node_key: "h", node_type: "handoff", config: {} },
      // Orphaned — nothing points at it.
      { node_key: "orphan", node_type: "end", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "orphan" &&
          i.severity === "warning" &&
          i.message.includes("unreachable"),
      ),
    ).toBe(true);
  });

  it("doesn't crash on unknown node_type — flags it", () => {
    const nodes = [
      { node_key: "s", node_type: "wibble", config: {} },
    ];
    const issues = validateFlowForActivation(
      { ...validFlow, entry_node_id: "s" },
      nodes,
    );
    expect(
      issues.some((i) => i.message.includes("Unknown node type")),
    ).toBe(true);
  });
});

describe("validateFlowForActivation — send_media", () => {
  const baseFlow = { ...validFlow, entry_node_id: "s" };
  const nodesWith = (mediaConfig: Record<string, unknown>) => [
    { node_key: "s", node_type: "start", config: { next_node_key: "m" } },
    { node_key: "m", node_type: "send_media", config: mediaConfig },
    { node_key: "h", node_type: "handoff", config: {} },
  ];

  it("passes on a fully-populated send_media node", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        media_type: "document",
        media_url: "https://cdn.example/invoice.pdf",
        caption: "Your invoice",
        filename: "invoice.pdf",
        next_node_key: "h",
      }),
    );
    expect(issues).toEqual([]);
  });

  it("flags missing media_url", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        media_type: "image",
        media_url: "",
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "m" && i.field === "media_url"),
    ).toBe(true);
  });

  it("flags missing media_type", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        media_url: "https://cdn.example/x.png",
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "m" && i.field === "media_type"),
    ).toBe(true);
  });

  it("flags next_node_key pointing at a non-existent node", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        media_type: "image",
        media_url: "https://cdn.example/x.png",
        next_node_key: "ghost",
      }),
    );
    expect(
      issues.some(
        (i) =>
          i.node_key === "m" &&
          i.field === "next_node_key" &&
          i.message.includes("ghost"),
      ),
    ).toBe(true);
  });

  it("flags caption exceeding 1024 chars", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        media_type: "image",
        media_url: "https://cdn.example/x.png",
        caption: "x".repeat(1025),
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "m" && i.field === "caption"),
    ).toBe(true);
  });

  it("contributes its next_node_key to reachability", () => {
    const set = reachableFromEntry(
      "s",
      nodesWith({
        media_type: "image",
        media_url: "https://cdn.example/x.png",
        next_node_key: "h",
      }),
    );
    expect(set).toEqual(new Set(["s", "m", "h"]));
  });
});

describe("validateFlowForActivation — create_deal", () => {
  const baseFlow = { ...validFlow, entry_node_id: "s" };
  const nodesWith = (dealConfig: Record<string, unknown>) => [
    { node_key: "s", node_type: "start", config: { next_node_key: "d" } },
    { node_key: "d", node_type: "create_deal", config: dealConfig },
    { node_key: "h", node_type: "handoff", config: {} },
  ];

  it("passes when pipeline, stage, title, and next node are set", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        pipeline_id: "pipe-1",
        stage_id: "stage-1",
        title: '{{ vars.name | "Customer" }} deal',
        next_node_key: "h",
      }),
    );
    expect(issues).toEqual([]);
  });

  it("flags missing sales pipeline", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        pipeline_id: "",
        stage_id: "stage-1",
        title: "New deal",
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "d" && i.field === "pipeline_id"),
    ).toBe(true);
  });

  it("flags missing lead stage", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        pipeline_id: "pipe-1",
        stage_id: "",
        title: "New deal",
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "d" && i.field === "stage_id"),
    ).toBe(true);
  });

  it("flags missing title", () => {
    const issues = validateFlowForActivation(
      baseFlow,
      nodesWith({
        pipeline_id: "pipe-1",
        stage_id: "stage-1",
        title: "  ",
        next_node_key: "h",
      }),
    );
    expect(
      issues.some((i) => i.node_key === "d" && i.field === "title"),
    ).toBe(true);
  });
});

describe("reachableFromEntry", () => {
  it("walks the graph from the entry", () => {
    const set = reachableFromEntry("start", validNodes);
    expect(set.has("start")).toBe(true);
    expect(set.has("menu")).toBe(true);
    expect(set.has("ho")).toBe(true);
  });

  it("returns the entry alone when no edges lead out", () => {
    const set = reachableFromEntry("only", [
      { node_key: "only", node_type: "handoff", config: {} },
    ]);
    expect(set).toEqual(new Set(["only"]));
  });

  it("survives a cycle (visited guard)", () => {
    const nodes = [
      { node_key: "a", node_type: "start", config: { next_node_key: "b" } },
      {
        node_key: "b",
        node_type: "send_buttons",
        config: {
          text: "Loop",
          buttons: [{ reply_id: "x", title: "Back", next_node_key: "a" }],
        },
      },
    ];
    const set = reachableFromEntry("a", nodes);
    expect(set).toEqual(new Set(["a", "b"]));
  });
});


describe("timeout branch reachability", () => {
  it.each(["send_template", "send_buttons", "send_list", "collect_input", "send_address", "send_flow"])(
    "follows the timeout branch of %s and its descendants",
    (node_type) => {
      const config = {
        reply_timeout_enabled: true,
        reply_timeout_amount: 1,
        reply_timeout_unit: "minutes",
        reply_timeout_next_node_key: "reminder",
      };
      const nodes = [
        { node_key: "prompt", node_type, config },
        { node_key: "reminder", node_type: "send_message", config: { next_node_key: "done" } },
        { node_key: "done", node_type: "end", config: {} },
      ];
      expect([...reachableFromEntry("prompt", nodes)]).toEqual(["prompt", "reminder", "done"]);
      config.reply_timeout_enabled = false;
      expect([...reachableFromEntry("prompt", nodes)]).toEqual(["prompt"]);
    },
  );
});

describe("validateFlowForActivation — WooCommerce payment method", () => {
  const wooFlow = (trigger_config: Record<string, unknown>) => ({
    ...validFlow,
    trigger_type: "woocommerce_order_placed" as const,
    trigger_config,
  });
  const triggerIssues = (trigger_config: Record<string, unknown>) =>
    validateFlowForActivation(wooFlow(trigger_config), validNodes).filter(
      (i) => i.field === "trigger_config.payment_type",
    );

  it("accepts any, cod, prepaid, and a missing value", () => {
    expect(triggerIssues({ payment_status: "any" })).toEqual([]);
    for (const payment_type of ["any", "cod", "prepaid"]) {
      expect(triggerIssues({ payment_status: "processing", payment_type })).toEqual([]);
    }
  });

  it("rejects unknown payment methods", () => {
    expect(triggerIssues({ payment_status: "any", payment_type: "Cash on delivery" })).toEqual([
      expect.objectContaining({ severity: "error" }),
    ]);
  });

  it("warns when Prepaid is paired with an unpaid order status", () => {
    expect(triggerIssues({ payment_status: "pending", payment_type: "prepaid" })).toEqual([
      expect.objectContaining({ severity: "warning" }),
    ]);
  });
});

describe("validateFlowForActivation — template response button branches", () => {
  const flow = (button_routes: Record<string, string>) => ({
    ...validFlow,
    trigger_type: "template_response" as const,
    trigger_config: {
      template_name: "lead_reactivation",
      buttons: ["Start Free Trial", "Book a demo call"],
      button_routes,
    },
    entry_node_id: "start",
  });
  const errors = (issues: ReturnType<typeof validateFlowForActivation>) =>
    issues.filter((i) => i.severity === "error" && i.field?.startsWith("trigger_config.button_routes"));

  it("accepts every button connected to an existing node", () => {
    expect(
      errors(validateFlowForActivation(flow({ "Start Free Trial": "start", "Book a demo call": "ho" }), validNodes)),
    ).toEqual([]);
  });

  it("flags an unconnected button and a missing target", () => {
    const issues = errors(
      validateFlowForActivation(flow({ "Start Free Trial": "nope" }), validNodes),
    );
    expect(issues.map((i) => i.message)).toEqual([
      'The "Start Free Trial" button is connected to a missing node "nope".',
      'Connect a node for the "Book a demo call" button.',
    ]);
  });
});
