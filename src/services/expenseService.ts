import type { Expense, StoreRepository } from "../db/repository.js";

/**
 * expenseService (Task 7.1, Requirements 5.1–5.2) — guided-step expense
 * logging with validation, plus a today-only listing for the daily brief.
 */

const hourMs = 60 * 60 * 1000;

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + hourMs).toISOString().slice(0, 10);
}

export interface AddExpenseInput {
  merchantId: number;
  description: string;
  amountNgn: number;
  createdAt?: string;
}

export function createExpenseService(repo: StoreRepository) {
  /**
   * Validates and persists one expense (description, amount) via the
   * repository. Throws on empty description or non-positive amount.
   */
  async function add(input: AddExpenseInput): Promise<number> {
    const description = input.description?.trim();
    if (!description) throw new Error("Expense description cannot be empty");
    if (!Number.isFinite(input.amountNgn) || input.amountNgn <= 0) {
      throw new Error("Expense amount must be positive");
    }
    return repo.addExpense({
      merchantId: input.merchantId,
      description,
      amountNgn: Math.round(input.amountNgn),
      createdAt: input.createdAt,
    });
  }

  /** Expenses recorded today (WAT) for a specific merchant — feeds the daily brief. */
  async function listToday(merchantId: number): Promise<Expense[]> {
    const today = watToday();
    return repo.listExpenses(merchantId, today, today);
  }

  return { add, listToday };
}

export type ExpenseService = ReturnType<typeof createExpenseService>;
