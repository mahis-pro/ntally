import { describe, expect, it } from "vitest";
import { OutboundMessage } from "../src/types.js";

const valid = {
  bodyText: "Welcome to your shop assistant",
  buttons: [{ id: "MENU_HOME", title: "Main Menu" }],
};

describe("OutboundMessage schema", () => {
  it("accepts a valid message", () => {
    expect(OutboundMessage.safeParse(valid).success).toBe(true);
  });

  it("rejects more than 3 buttons", () => {
    const buttons = [1, 2, 3, 4].map((n) => ({
      id: `B${n}`,
      title: `Btn ${n}`,
    }));
    expect(
      OutboundMessage.safeParse({ ...valid, buttons }).success,
    ).toBe(false);
  });

  it("rejects empty bodyText", () => {
    expect(
      OutboundMessage.safeParse({ ...valid, bodyText: "" }).success,
    ).toBe(false);
  });

  it("rejects a button title over 20 chars", () => {
    expect(
      OutboundMessage.safeParse({
        ...valid,
        buttons: [{ id: "B1", title: "x".repeat(21) }],
      }).success,
    ).toBe(false);
  });

  it("rejects a list row missing description", () => {
    const bad = OutboundMessage.safeParse({
      bodyText: "Pick a product",
      listButtonLabel: "View stock",
      listSections: [
        {
          title: "Stock",
          rows: [{ id: "STOCK_VIEW:RICE", title: "Rice" }],
        },
      ],
    });
    expect(bad.success).toBe(false);
  });

  it("accepts a full valid list message", () => {
    const good = OutboundMessage.safeParse({
      bodyText: "Pick a product",
      listButtonLabel: "View stock",
      listSections: [
        {
          title: "Stock",
          rows: [
            {
              id: "STOCK_VIEW:RICE",
              title: "Rice",
              description: "50kg bag, 12 in stock",
            },
          ],
        },
      ],
    });
    expect(good.success).toBe(true);
  });
});
