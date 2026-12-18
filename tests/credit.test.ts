import { beforeEach, describe, expect, it } from "vitest";
import { SqliteRepository, type StoreRepository } from "../src/db/repository.js";
import { seedIfEmpty } from "../src/db/seed.js";
import { createCreditService, formatNgn, type CreditService } from "../src/services/creditService.js";
import type { OrchestratorModel } from "../src/ai/orchestrator.js";

const MERCHANT_PHONE = "+2348012345678";
const DAY = "2025-06-15";

function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

let repo: StoreRepository;
let service: CreditService;
let merchantId: number;

beforeEach(async () => {
  repo = new SqliteRepository(":memory:");
  const summary = await seedIfEmpty(repo, MERCHANT_PHONE);
  expect(summary.seeded).toBe(true);
  expect(summary.creditEntries).toBe(2);
  const merchant = await repo.getMerchant();
  merchantId = merchant!.id;
  service = createCreditService(repo);
});

describe("creditService.create", () => {
  it("adds a new open entry visible in listOpen and the open-credit total", async () => {
    const openTotalBefore = (await repo.dailyAggregates(merchantId, watToday()))
      .openCreditNgn; // 14500 + 8000
    expect(openTotalBefore).toBe(22500);

    const entry = await service.create({
      merchantId,
      debtorName: "Alhaji Sule",
      amountNgn: 23000,
      dueDate: addDays(watToday(), 3),
      preferredLanguage: "hausa",
    });
    expect(entry.status).toBe("OPEN");
    expect(entry.amountNgn).toBe(23000);

    const open = await service.listOpen(merchantId);
    expect(open).toHaveLength(3);
    expect(open.map((c) => c.debtorName)).toContain("Alhaji Sule");
    expect((await repo.dailyAggregates(merchantId, watToday())).openCreditNgn).toBe(45500);
  });

  it("rejects invalid names, amounts and due dates", async () => {
    await expect(
      service.create({ merchantId, debtorName: "A", amountNgn: 500, dueDate: DAY }),
    ).rejects.toThrow();
    await expect(
      service.create({ merchantId, debtorName: "Somebody", amountNgn: 0, dueDate: DAY }),
    ).rejects.toThrow();
    await expect(
      service.create({ merchantId, debtorName: "Somebody", amountNgn: 500, dueDate: "15/06/2025" }),
    ).rejects.toThrow();
  });
});

describe("creditService.settle — Requirement 4.3, Property 4", () => {
  it("settling by debtor name removes the entry from open-credit totals", async () => {
    const today = watToday();
    const before = (await repo.dailyAggregates(merchantId, today)).openCreditNgn;
    expect(before).toBe(22500);

    const settled = await service.settle(merchantId, { debtorName: "Brother Tunde" });
    expect(settled).toBe(1);

    const open = await service.listOpen(merchantId);
    expect(open.map((c) => c.debtorName)).not.toContain("Brother Tunde");
    expect((await repo.dailyAggregates(merchantId, today)).openCreditNgn).toBe(before - 8000);
  });

  it("settling by id also clears the entry, and re-settling is a no-op", async () => {
    const tunde = (await service.listOpen(merchantId)).find((c) => c.debtorName === "Brother Tunde")!;
    expect(await service.settle(merchantId, tunde.id)).toBe(1);
    expect(await service.listOpen(merchantId)).toHaveLength(1);
    expect(await service.settle(merchantId, tunde.id)).toBe(0);
  });

  it("accepts a plain id or plain name", async () => {
    const tunde = (await service.listOpen(merchantId)).find((c) => c.debtorName === "Brother Tunde")!;
    expect(await service.settle(merchantId, tunde.id)).toBe(1);
    expect(await service.settle(merchantId, "Mama Bola")).toBe(1);
    expect(await service.listOpen(merchantId)).toHaveLength(0);
    expect((await repo.dailyAggregates(merchantId, watToday())).openCreditNgn).toBe(0);
  });
});

describe("generateWaLink (Feature 3)", () => {
  it("returns null when the entry has no phone", async () => {
    const entry = await service.create({
      merchantId,
      debtorName: "No Phone",
      amountNgn: 1500,
      dueDate: addDays(watToday(), 1),
    });
    expect(service.generateWaLink({ ...entry, debtorPhone: null })).toBeNull();
  });

  it("normalizes local formats and embeds an encoded reminder", async () => {
    const entry = await service.create({
      merchantId,
      debtorName: "Local Format",
      amountNgn: 2500,
      dueDate: addDays(watToday(), 2),
      debtorPhone: "08051112222",
    });
    const link = service.generateWaLink(entry)!;
    expect(link).toContain("https://wa.me/2348051112222?text=");
    // The pre-filled text is the URL-encoded reminder template.
    const decoded = decodeURIComponent(link.split("?text=")[1]);
    expect(decoded).toContain("Local Format");
    expect(decoded).toContain(formatNgn(2500));
  });

  it("keeps an already-international 234 number untouched", async () => {
    const entry = await service.create({
      merchantId,
      debtorName: "Intl Format",
      amountNgn: 900,
      dueDate: addDays(watToday(), 1),
      debtorPhone: "+2348099001122",
    });
    expect(service.generateWaLink(entry)!).toContain("https://wa.me/2348099001122?");
  });

  /**
   * Property: for ANY debtor phone with at least 7 digits, the generated
   * link always targets wa.me followed by pure digits (local 0-prefix and
   * bare 10-digit locals always normalized to the 234 country code).
   */
  it("always produces a digits-only wa.me target for random phones", async () => {
    let seed = 424242;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let i = 0; i < 50; i++) {
      const local = `0${String(7000000000 + (rand() % 999999999)).slice(0, 9)}`;
      const entry = await service.create({
        merchantId,
        debtorName: `Phone Debtor ${i}`,
        amountNgn: 1000 + i,
        dueDate: addDays(watToday(), 1),
        debtorPhone: local,
      });
      const link = service.generateWaLink(entry);
      expect(link).not.toBeNull();
      const target = link!.split("?")[0].replace("https://wa.me/", "");
      expect(target).toMatch(/^\d+$/);
      expect(target.startsWith("0")).toBe(false);
    }
  });
});

describe("formatNgn", () => {
  it("formats naira with thousands separators", () => {
    expect(formatNgn(14500)).toBe("₦14,500");
    expect(formatNgn(8000)).toBe("₦8,000");
    expect(formatNgn(1000000)).toBe("₦1,000,000");
    expect(formatNgn(500)).toBe("₦500");
  });
});

describe("creditService.remind — Requirement 4.2 (multilingual, exact balance)", () => {
  const LANGS = [
    { lang: "yoruba", name: "Chief Ogundele", amount: 14500 },
    { lang: "hausa", name: "Malam Yusuf", amount: 23000 },
    { lang: "pidgin", name: "Sister Efe", amount: 8000 },
    { lang: "english", name: "Mrs Adeyemi", amount: 36750 },
  ] as const;

  it.each(LANGS.map((l) => [l.lang, l] as const))(
    "%s reminder contains the exact amount, debtor name and due date",
    async (_lang, { name, amount }) => {
      const due = addDays(watToday(), 2);
      const entry = await service.create({
        merchantId,
        debtorName: name,
        amountNgn: amount,
        dueDate: due,
        preferredLanguage: _lang,
      });
      const text = service.remind(entry);
      expect(text).toContain(formatNgn(amount));
      expect(text).toContain(name);
      expect(text).toContain(due);
      expect(text).toContain("Fatima Foodstuff & Provisions");
      expect(text).not.toContain("OVERDUE");
    },
  );

  it("marks a past-due entry as OVERDUE (seeded Brother Tunde, pidgin)", async () => {
    const tunde = (await service.listOpen(merchantId)).find((c) => c.debtorName === "Brother Tunde")!;
    expect(tunde.dueDate < watToday()).toBe(true);
    const text = service.remind(tunde);
    expect(text).toContain("OVERDUE");
    expect(text).toContain(formatNgn(8000));
    expect(text).toContain("Brother Tunde");
    expect(text).toContain(tunde.dueDate);
  });

  it("falls back to the pidgin template for unknown languages", async () => {
    const due = addDays(watToday(), 1);
    const entry = await service.create({
      merchantId,
      debtorName: "Chidi Okafor",
      amountNgn: 5200,
      dueDate: due,
      preferredLanguage: "french",
    });
    const text = service.remind(entry);
    expect(text).toContain("Abeg");
    expect(text).toContain(formatNgn(5200));
    expect(text).toContain("Chidi Okafor");
    expect(text).toContain(due);
  });

  it("renderReminder(merchantId, id) renders the seeded entries (Brother Tunde, Mama Bola)", async () => {
    const open = await service.listOpen(merchantId);
    const tunde = open.find((c) => c.debtorName === "Brother Tunde")!;
    const bola = open.find((c) => c.debtorName === "Mama Bola")!;

    const tundeText = await service.renderReminder(merchantId, tunde.id);
    const bolaText = await service.renderReminder(merchantId, bola.id);

    expect(tundeText).toContain(formatNgn(8000));
    expect(tundeText).toContain("OVERDUE");
    expect(bolaText).toContain(formatNgn(14500));
    expect(bolaText).not.toContain("OVERDUE");
    expect(bolaText).toContain("Mama Bola");
  });

  it("renderReminder throws for unknown ids", async () => {
    await expect(service.renderReminder(merchantId, 9999)).rejects.toThrow(/No open credit entry/);
  });

  /**
   * Property: for ANY positive integer amount, the reminder always carries
   * the exact formatted balance (no LLM, no rounding drift).
   */
  it("always embeds the exactly-formatted amount for random amounts", async () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let i = 0; i < 100; i++) {
      const amount = 1 + (rand() % 5_000_000);
      const entry = await service.create({
        merchantId,
        debtorName: `Debtor ${i}`,
        amountNgn: amount,
        dueDate: addDays(watToday(), 1),
        preferredLanguage: ["yoruba", "hausa", "pidgin", "english"][i % 4],
      });
      const text = service.remind(entry);
      expect(text).toContain(formatNgn(amount));
      expect(text).toContain(`Debtor ${i}`);
    }
  });
});
