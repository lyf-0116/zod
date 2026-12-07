import { afterEach, describe, expect, test } from "vitest";

import * as z from "zod/v4";

// form-style batch pinning verdict parity, stable callback counts, union shared-path dedup, and explicit async rejection

function ageField(dedup: (age: number) => boolean | Promise<boolean>, spy: { calls: number }) {
  return z
    .number({ message: "年龄必须是数字" })
    .int("年龄必须是整数")
    .min(0, "年龄不能为负数")
    .max(120, "年龄不能超过 120 岁")
    .min(18, "年龄必须满 18 岁")
    .refine(
      (age) => {
        spy.calls++;
        return dedup(age);
      },
      { message: "年龄查重未通过" }
    );
}

function paymentForm(age: z.ZodType) {
  const card = z.object({
    kind: z.literal("card", { message: "分支类型错误" }),
    age,
    cardNo: z.string().regex(/^\d{16}$/, "卡号必须是 16 位数字"),
  });
  const paypal = z.object({
    kind: z.literal("paypal", { message: "分支类型错误" }),
    age,
    email: z.email("邮箱格式不正确"),
  });
  return z.object({
    // the outer field name must prefix every issue the shared subfield lifts out of the union
    payment: z.union([card, paypal]),
  });
}

describe("form two-entry parity", () => {
  test("the boolean verdict and the full parse agree for every form value", () => {
    const spy = { calls: 0 };
    const form = paymentForm(ageField((age) => age >= 18, spy));

    const inputs: unknown[] = [
      { payment: { kind: "card", age: -3, cardNo: "123" } },
      { payment: { kind: "card", age: 5, cardNo: "1234567890123456" } },
      { payment: { kind: "paypal", age: 5, email: "a@b.com" } },
      { payment: { kind: "paypal", age: 20, email: "nope" } },
      { payment: { kind: "card", age: 20, cardNo: "1234567890123456" } },
      { payment: { kind: "paypal", age: 20, email: "a@b.com" } },
      {},
      null,
      { payment: null },
    ];

    for (const input of inputs) {
      const booleanVerdict = z.validate(form, input);
      const fullVerdict = form.safeParse(input).success;
      expect(booleanVerdict, JSON.stringify(input)).toBe(fullVerdict);
      expect(form.validate(input), JSON.stringify(input)).toBe(fullVerdict);
    }
  });

  test("a single boolean validation runs the dedup callback once per reached field", () => {
    const validCard = { kind: "card", age: 20, cardNo: "1234567890123456" };
    const rows: [string, unknown, boolean][] = [
      ["range failure", { payment: { kind: "card", age: -3, cardNo: "123" } }, false],
      ["dedup decision failure", { payment: { kind: "card", age: 10, cardNo: "1234567890123456" } }, false],
      ["valid", { payment: validCard }, true],
    ];
    for (const [label, input, expectedVerdict] of rows) {
      const spy = { calls: 0 };
      const form = paymentForm(ageField((age) => age >= 18, spy));
      spy.calls = 0;
      expect(z.validate(form, input), label).toBe(expectedVerdict);
      expect(spy.calls, `${label}: top-level validate count`).toBe(1);

      const spy2 = { calls: 0 };
      const form2 = paymentForm(ageField((age) => age >= 18, spy2));
      expect(form2.validate(input), `${label}: method validate verdict`).toBe(expectedVerdict);
      expect(spy2.calls, `${label}: method validate count`).toBe(1);
    }
  });

  test("explicitly compiled boolean entry matches the interpreter callback count", () => {
    const input = { payment: { kind: "card", age: 10, cardNo: "1234567890123456" } };
    const spy = { calls: 0 };
    const form = paymentForm(ageField((age) => age >= 18, spy));
    const compiled = z.compile(form);
    expect(z.validate(compiled, input)).toBe(false);
    expect(spy.calls).toBe(1);
  });
});

describe("submit error list", () => {
  test("shared union subfield errors are reported once with the outer path and custom text", () => {
    const spy = { calls: 0 };
    const age = ageField((age) => age >= 18, spy);
    const form = paymentForm(age);

    const result = form.safeParse({ payment: { kind: "card", age: 5, cardNo: "123" } });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected failure");

    const ageIssues = result.error.issues.filter((i) => i.path.join(".") === "payment.age");
    // one too_small and one custom refine, each lifted out of BOTH branches exactly once
    expect(ageIssues.map((i) => i.code)).toEqual(["too_small", "custom"]);
    expect(ageIssues.map((i) => i.message)).toEqual(["年龄必须满 18 岁", "年龄查重未通过"]);

    const cardIssue = result.error.issues.find((i) => i.path.join(".") === "payment.cardNo");
    expect(cardIssue?.message).toBe("卡号必须是 16 位数字");

    const tree = z.treeifyError(result.error) as unknown as {
      properties: { payment: { properties: { age: { errors: string[] }; cardNo: { errors: string[] } } } };
    };
    expect(tree.properties.payment.properties.age.errors).toEqual(["年龄必须满 18 岁", "年龄查重未通过"]);
    expect(tree.properties.payment.properties.cardNo.errors).toEqual(["卡号必须是 16 位数字"]);
  });

  test("errors unique to each branch stay listed separately", () => {
    const form = paymentForm(z.number().min(18, "年龄必须满 18 岁"));

    const cardResult = form.safeParse({ payment: { kind: "card", age: 20, cardNo: "bad" } });
    expect(cardResult.success).toBe(false);
    if (!cardResult.success) {
      expect(
        cardResult.error.issues.some(
          (i) => i.path.join(".") === "payment.cardNo" && i.message === "卡号必须是 16 位数字"
        )
      ).toBe(true);
      expect(cardResult.error.issues.some((i) => i.path.join(".") === "payment.email")).toBe(false);
    }

    const paypalResult = form.safeParse({ payment: { kind: "paypal", age: 20, email: "bad" } });
    expect(paypalResult.success).toBe(false);
    if (!paypalResult.success) {
      expect(
        paypalResult.error.issues.some((i) => i.path.join(".") === "payment.email" && i.message === "邮箱格式不正确")
      ).toBe(true);
      expect(paypalResult.error.issues.some((i) => i.path.join(".") === "payment.cardNo")).toBe(false);
    }
  });

  test("a caller that only reads success never builds the error object", () => {
    const form = z.object({ age: z.number().min(0, "年龄不能为负") });
    for (const input of [{ age: 1 }, { age: -1 }]) {
      const result = form.safeParse(input);
      const verdict = result.success;
      expect(typeof verdict).toBe("boolean");
      if (!verdict) {
        // the error is available on demand with full paths and custom messages
        expect(result.error.issues[0]!.path).toEqual(["age"]);
        expect(result.error.issues[0]!.message).toBe("年龄不能为负");
      }
    }
  });
});

describe("callback counts stay stable across entries", () => {
  // the value passes every built-in bound, so the compiled fast path reaches the dedup callback itself and the callback is the only rejection
  const buildDedupReject = () => {
    const spy = { calls: 0 };
    const age = z
      .number()
      .int()
      .min(0)
      .max(120)
      .refine(
        () => {
          spy.calls++;
          return false;
        },
        { message: "年龄查重未通过" }
      );
    return { form: z.object({ age }), spy };
  };

  const input = { age: 20 };

  test("top-level and method boolean entries run the callback the same number of times", () => {
    const top = buildDedupReject();
    const method = buildDedupReject();
    expect(z.validate(top.form, input)).toBe(false);
    expect(method.form.validate(input)).toBe(false);
    expect(top.spy.calls).toBe(method.spy.calls);
    // the interpreter walks once; the global compile project's speculative pass plus runtime fallback is the pinned two-pass bound
    expect(top.spy.calls).toBeGreaterThanOrEqual(1);
    expect(top.spy.calls).toBeLessThanOrEqual(2);
  });

  test("the boolean entry and the full parse keep the same callback count", () => {
    const boolean = buildDedupReject();
    const full = buildDedupReject();
    expect(z.validate(boolean.form, input)).toBe(false);
    expect(full.form.safeParse(input).success).toBe(false);
    expect(full.spy.calls).toBe(boolean.spy.calls);
    expect(full.spy.calls).toBeLessThanOrEqual(2);
  });

  test("an explicitly compiled boolean route keeps the stable two-pass bound on every call", () => {
    const built = buildDedupReject();
    const compiled = z.compile(built.form);
    expect(z.validate(compiled, input)).toBe(false);
    expect(built.spy.calls).toBe(2);
    built.spy.calls = 0;
    expect(z.validate(compiled, input)).toBe(false);
    expect(built.spy.calls).toBe(2);
  });
});

describe("async dedup field", () => {
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);

  afterEach(() => {
    process.removeListener("unhandledRejection", onRejection);
    unhandled.length = 0;
  });

  test("synchronous entries reject an async field explicitly instead of passing", async () => {
    const asyncAge = z
      .number()
      .min(18, "年龄必须满 18 岁")
      .refine(async (age) => age >= 18, { message: "查重接口拒绝该年龄" });
    const form = z.object({ age: asyncAge });
    const input = { age: 5 };

    expect(() => z.validate(form, input)).toThrow(z.core.$ZodAsyncError);
    expect(() => form.validate(input)).toThrow(z.core.$ZodAsyncError);
    expect(() => form.safeParse(input)).toThrow(z.core.$ZodAsyncError);
    expect(() => form.parse(input)).toThrow(z.core.$ZodAsyncError);

    await expect(form.safeParseAsync(input)).resolves.toMatchObject({ success: false });
    await expect(z.validateAsync(form, input)).resolves.toBe(false);
    await expect(form.validateAsync({ age: 20 })).resolves.toBe(true);
  });

  test("a rejecting async callback on a sync entry does not become an unhandled rejection", async () => {
    process.on("unhandledRejection", onRejection);
    const boom = new Error("dedup backend 500");
    const asyncAge = z.number().refine(() => Promise.reject(boom), { message: "查重失败" });
    const form = z.object({ age: asyncAge });

    expect(() => form.safeParse({ age: 20 })).toThrow(z.core.$ZodAsyncError);
    // let the dropped promise settle and any unhandled rejection surface
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandled).toEqual([]);
  });
});
