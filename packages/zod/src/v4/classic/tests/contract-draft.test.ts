import { describe, expect, test } from "vitest";

import * as z from "zod/v4";

// the panel re-derives full and compact drafts from one definition with cross-field rules, a self-referential tree, and a discriminator union

const rangeHolds = (d: { min?: number | undefined; max?: number | undefined }) =>
  d.min === undefined || d.max === undefined || d.max >= d.min;

const KINDS = [
  "card",
  "paypal",
  "bank",
  "wallet",
  "crypto",
  "cash",
  "coupon",
  "credit",
  "debit",
  "wire",
  "check",
  "apple",
] as const;

function buildContract() {
  const Category: z.ZodType<any> = z.lazy(() =>
    z
      .object({
        id: z.number(),
        name: z.string(),
        min: z.number().optional(),
        max: z.number().optional(),
        children: z.array(Category),
      })
      .refine(rangeHolds, { message: "分类区间上限不能小于下限", path: ["max"] })
  );

  const branches = KINDS.map((kind) =>
    z.object({
      kind: z.literal(kind),
      code: z.string().regex(new RegExp(`^${kind.slice(0, 3).toUpperCase()}\\d{4}$`), `${kind} 凭证格式错误`),
    })
  );
  const Payment = z.discriminatedUnion("kind", branches as any);

  const Form = z
    .object({
      title: z.string(),
      start: z.number(),
      end: z.number(),
      category: Category,
      payment: Payment,
    })
    .refine(
      (d) => {
        const start = d.start as number | undefined;
        const end = d.end as number | undefined;
        return start === undefined || end === undefined || end >= start;
      },
      { message: "结束时间不能早于开始时间", path: ["end"] }
    );

  // full tab: every field may start blank
  const fullDraft = Form.partial();
  // compact tab: pick the fields the rule needs, then derive the blankable draft
  const compactDraft = Form.pick({ title: true, start: true, end: true }).partial();

  return { Form, Category, Payment, fullDraft, compactDraft };
}

const chainTree = (depth: number, leafBad: boolean): unknown => {
  let node: any = { id: 0, name: "leaf", min: leafBad ? 9 : 1, max: 1, children: [] };
  for (let i = 1; i <= depth; i++) {
    node = { id: i, name: `n${i}`, min: 1, max: 10, children: [node] };
  }
  return node;
};

const validCategory = {
  id: 1,
  name: "root",
  min: 1,
  max: 10,
  children: [{ id: 2, name: "leaf", min: 1, max: 2, children: [] }],
};

describe("contract draft derivation", () => {
  test("both tabs derive from the definition without throwing and keep the cross-field rule", () => {
    const contract = buildContract();

    expect(() => contract.Form.partial()).not.toThrow();
    expect(() => contract.Form.pick({ title: true, start: true, end: true })).not.toThrow();
    expect(() => contract.Form.omit({ category: true, payment: true, title: true })).not.toThrow();

    const blankFull = contract.fullDraft.safeParse({});
    expect(blankFull.success).toBe(true);

    const badFull = contract.fullDraft.safeParse({ start: 1, end: 0 });
    expect(badFull.success).toBe(false);
    if (!badFull.success) {
      expect(badFull.error.issues).toEqual([
        expect.objectContaining({ path: ["end"], code: "custom", message: "结束时间不能早于开始时间" }),
      ]);
    }

    const goodFull = contract.fullDraft.safeParse({ title: "t", start: 1, end: 2 });
    expect(goodFull.success).toBe(true);
  });

  test("the compact view runs the rule on the picked fields and drops unpicked ones", () => {
    const contract = buildContract();

    expect(contract.compactDraft.safeParse({}).success).toBe(true);

    const bad = contract.compactDraft.safeParse({ title: "t", start: 1, end: 0 });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues.map((i) => [i.path.join("."), i.message])).toEqual([["end", "结束时间不能早于开始时间"]]);
    }

    const good = contract.compactDraft.safeParse({ title: "t", start: 1, end: 2 });
    expect(good.success).toBe(true);
    if (good.success) {
      expect(good.data).toEqual({ title: "t", start: 1, end: 2 });
      expect("category" in good.data).toBe(false);
      expect("payment" in good.data).toBe(false);
    }
  });

  test("re-deriving on every open stays independent and validates the whole contract", () => {
    const first = buildContract();
    const second = buildContract();

    const input = {
      title: "设计稿",
      start: 1,
      end: 2,
      category: validCategory,
      payment: { kind: "card", code: "CAR1234" },
    };

    for (const contract of [first, second]) {
      const result = contract.Form.safeParse(input);
      expect(result.success).toBe(true);
    }

    const badPayment = second.Form.safeParse({
      title: "t",
      start: 1,
      end: 2,
      category: validCategory,
      payment: { kind: "mystery" },
    });
    expect(badPayment.success).toBe(false);
  });
});

describe("tree category nodes", () => {
  test("a rule on a self-referential node is attributed to the failing node at its own path", () => {
    const { Category } = buildContract();

    const result = Category.safeParse(chainTree(6, true));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      const issue = result.error.issues[0]!;
      expect(issue.code).toBe("custom");
      expect(issue.message).toBe("分类区间上限不能小于下限");
      expect(issue.path).toEqual([
        "children",
        0,
        "children",
        0,
        "children",
        0,
        "children",
        0,
        "children",
        0,
        "children",
        0,
        "max",
      ]);
    }

    expect(Category.safeParse(chainTree(6, false)).success).toBe(true);
  });

  test("every violating tree node reports at its own level", () => {
    const { Category } = buildContract();
    const allBad = (depth: number): unknown =>
      depth <= 0
        ? { id: 0, name: "leaf", min: 9, max: 1, children: [] }
        : { id: depth, name: `n${depth}`, min: 9, max: 1, children: [allBad(depth - 1)] };

    const result = Category.safeParse(allBad(3));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.path.join("."))).toEqual([
        "children.0.children.0.children.0.max",
        "children.0.children.0.max",
        "children.0.max",
        "max",
      ]);
    }
  });

  test("a deep chain parses without overflowing and shared/cyclic subtrees keep one instance", () => {
    const { Category } = buildContract();

    expect(Category.safeParse(chainTree(128, true)).success).toBe(false);
    expect(Category.safeParse(chainTree(128, false)).success).toBe(true);

    const shared = { id: 7, name: "shared", min: 1, max: 2, children: [] };
    const Pair = z.object({ a: Category, b: Category });
    const out = Pair.parse({ a: shared, b: shared });
    expect(out.a).toBe(out.b);

    const cyclic: any = { id: 1, name: "root", min: 1, max: 10, children: [] };
    cyclic.children.push(cyclic);
    const cycled = Category.parse(cyclic);
    expect(cycled.children[0]).toBe(cycled);
  });
});

describe("polymorphic discriminator", () => {
  test("a wrong discriminator key yields one key issue instead of every branch diff", () => {
    const { Payment } = buildContract();

    const result = Payment.safeParse({ kind: "mystery", code: "X" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]).toEqual(expect.objectContaining({ code: "invalid_union", path: ["kind"] }));
      expect(JSON.stringify(result.error.issues)).not.toContain("card 凭证格式错误");
    }
  });

  test("the matching branch reports its own field errors with custom text", () => {
    const { Payment } = buildContract();

    const bad = Payment.safeParse({ kind: "card", code: "bad" });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues.some((i) => i.path.join(".") === "code" && i.message === "card 凭证格式错误")).toBe(true);
    }

    expect(Payment.safeParse({ kind: "card", code: "CAR1234" }).success).toBe(true);
    expect(Payment.safeParse({ kind: "paypal", code: "PAY1234" }).success).toBe(true);
  });

  test("a wrong tag nested in the form is prefixed by the field path", () => {
    const { Form } = buildContract();

    const result = Form.safeParse({
      title: "t",
      start: 1,
      end: 2,
      category: validCategory,
      payment: { kind: "nope" },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join(".") === "payment.kind")).toBe(true);
      expect(result.error.issues.length).toBe(1);
    }
  });
});

describe("row list", () => {
  test("rows carrying rule-bearing tree and polymorphic nodes fail in linear issue count", () => {
    const { Category, Payment } = buildContract();
    const Row = z.object({ id: z.number(), category: Category, payment: Payment });
    const List = z.array(Row);

    const rows = Array.from({ length: 80 }, (_, index) => ({
      id: index,
      category: chainTree(2, index % 3 === 0),
      payment: index % 2 === 0 ? { kind: "mystery" } : { kind: "card", code: "CAR1234" },
    }));

    const result = List.safeParse(rows);
    expect(result.success).toBe(false);
    if (!result.success) {
      const badCategories = Array.from({ length: 80 }, (_, i) => i % 3 === 0).filter(Boolean).length;
      const badPayments = Array.from({ length: 80 }, (_, i) => i % 2 === 0).filter(Boolean).length;
      expect(result.error.issues).toHaveLength(badCategories + badPayments);
      expect(result.error.issues.every((issue) => typeof issue.path[0] === "number")).toBe(true);
      expect(result.error.message.length).toBeLessThan(100_000);

      const tree = z.treeifyError(result.error) as any;
      expect(tree.items?.[0]).toBeDefined();
      expect(tree.items?.[0]?.properties?.payment?.properties?.kind?.errors?.[0]).toMatch(
        /^Invalid discriminator value/
      );
    }
  });
});

describe("recursive deep partial draft", () => {
  test("deepPartial derives through checked objects and the deferred tree without throwing", () => {
    const contract = buildContract();
    const draft = z.deepPartial(contract.Form);

    expect(draft.safeParse({}).success).toBe(true);

    const badTree = chainTree(2, true);
    const result = draft.safeParse({
      title: "t",
      start: 1,
      end: 2,
      category: badTree,
      payment: { kind: "card", code: "CAR1234" },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.path.join("."))).toContain("category.children.0.children.0.max");
      const treeIssue = result.error.issues.find((i) => i.path.join(".") === "category.children.0.children.0.max");
      expect(treeIssue?.message).toBe("分类区间上限不能小于下限");
    }
  });

  test("pick followed by deepPartial keeps the root rule on the compact view", () => {
    const contract = buildContract();
    const compact = z.deepPartial(contract.Form.pick({ title: true, start: true, end: true }));

    expect(compact.safeParse({}).success).toBe(true);
    const bad = compact.safeParse({ title: "t", start: 1, end: 0 });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues.map((i) => [i.path.join("."), i.message])).toEqual([["end", "结束时间不能早于开始时间"]]);
    }
  });
});
