import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { NextApiRequest, NextApiResponse } from "next";

test("paper API creates owner-scoped tests, protects open lots, and preserves archived history",
  { skip: !process.env.DATABASE_URL }, async () => {
    process.env.SECRET_KEY ??= "paper-api-test-only";
    const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
    const { generateToken } = await import("@/utils/auth");
    const { paperTestsHandler, paperTestHandler } = await import("@/src/modules/paper/http");
    const unique = randomUUID();
    const [owner, outsider] = await Promise.all(["owner", "outsider"].map(label =>
      prisma.user.create({ data: { email: `${label}-${unique}@example.test`, passwordHash: "test" } })));
    const symbol = `PAPER${unique.replaceAll("-", "").slice(0, 10).toUpperCase()}USDC`;
    const call = async (handler: typeof paperTestsHandler, method: string, email?: string, body?: unknown, id?: string) => {
      let status = 200, json: any;
      const res = {
        status(code: number) { status = code; return this; },
        json(value: unknown) { json = value; return this; },
        setHeader() { return this; },
      };
      await handler({ method, cookies: email ? { token: generateToken(email) } : {}, body, query: { id } } as unknown as NextApiRequest,
        res as unknown as NextApiResponse);
      return { status, json };
    };
    try {
      await prisma.pair.create({ data: { symbol, decimals: 8 } });
      const { versions: [version] } = await prisma.strategy.create({ data: { userId: owner.id, name: "Paper test",
        versions: { create: { version: 1, definition: { schemaVersion: 1, name: "Paper test",
          entry: { indicator: "RSI", period: 14, operator: "LT", value: 30 },
          exit: { indicator: "RSI", period: 14, operator: "GT", value: 70 } } } } }, include: { versions: true } });
      const cfg = { name: "Test", pairSymbol: symbol, assignedBudget: "25", amountPerPosition: "10",
        maxOpenPositions: 2, strategyVersionId: version.id, timeframe: "15m" };
      assert.equal((await call(paperTestsHandler, "GET")).status, 401);
      assert.equal((await call(paperTestsHandler, "POST", outsider.email, cfg)).status, 400);
      assert.equal((await call(paperTestsHandler, "POST", owner.email, { ...cfg, maxOpenPositions: 0 })).status, 400);
      const created = await call(paperTestsHandler, "POST", owner.email, cfg);
      assert.equal(created.status, 201);
      const id: string = created.json.test.id;
      const change = (action: string, email = owner.email) => call(paperTestHandler, "PATCH", email, { action }, id);
      assert.equal(created.json.test.cash, "25");
      assert.deepEqual((await call(paperTestsHandler, "GET", outsider.email)).json.tests, []);
      assert.equal((await change("activate", outsider.email)).status, 404);
      assert.equal((await change("activate")).json.test.status, "ACTIVE");
      const lot = await prisma.paperPosition.create({ data: { paperTestId: id, quantity: "1", entryPrice: "9",
        entryNotional: "9", entryFee: "0.01", openedAt: new Date() } });
      assert.equal((await change("deactivate")).json.test.status, "EXIT_ONLY");
      assert.equal((await change("archive")).status, 409);
      await prisma.paperPosition.update({ where: { id: lot.id }, data: { status: "CLOSED", closedAt: new Date(), exitPrice: "10" } });
      assert.equal((await change("archive")).json.test.status, "ARCHIVED");
      assert.equal((await change("activate")).status, 409);
      const detail = await call(paperTestHandler, "GET", owner.email, undefined, id);
      assert.equal(detail.json.positions[0].id, lot.id);
      assert.equal(detail.json.positions[0].status, "CLOSED");
    } finally {
      await prisma.paperTest.deleteMany({ where: { userId: owner.id } });
      await prisma.user.deleteMany({ where: { id: { in: [owner.id, outsider.id] } } });
      await prisma.pair.deleteMany({ where: { symbol } });
    }
  });
