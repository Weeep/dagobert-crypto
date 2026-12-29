import { unzipSync, strFromU8 } from "fflate";
import { setTimeout as sleep } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { MINUTE_MS } from "./retention";

const archiveBase = "https://data.binance.vision/data/spot/monthly/klines";
const apiBase = "https://data-api.binance.vision/api/v3/";
const amount = /^\d{1,20}(?:\.\d{1,18})?$/;

function decodeRow(symbol: string, row: unknown[]): Prisma.BacktestMinuteCandleCreateManyInput & { openTime: Date } {
  const timestamp = Number(row[0]);
  const openTime = timestamp >= 1e15 ? timestamp / 1000 : timestamp;
  const [open, high, low, close, volume, quoteVolume] = [1, 2, 3, 4, 5, 7].map((index) => String(row[index]));
  const trades = Number(row[8]);
  if (!Number.isSafeInteger(openTime) || openTime < 0 || openTime % MINUTE_MS !== 0 ||
      ![open, high, low, close, volume, quoteVolume].every((value) => amount.test(value)) ||
      !Number.isInteger(trades) || trades < 0 || trades > 2_147_483_647) {
    throw new Error("Invalid Binance minute candle.");
  }
  return { pairSymbol: symbol, openTime: new Date(openTime), open, high, low, close, volume, quoteVolume, trades };
}

async function request(url: string, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]) });
    if (response.ok || response.status === 404) return response;
    const retry = attempt < 2 && (response.status === 429 || response.status >= 500);
    if (!retry) throw new Error(`Binance returned HTTP ${response.status}.`);
    const retryAfter = Number(response.headers.get("retry-after"));
    await response.body?.cancel();
    await sleep(Math.min(30, Math.max(retryAfter || 0, attempt + 1)) * 1000, undefined, { signal });
  }
}

export const binanceMinuteCandles = {
  async archive(symbol: string, month: string, signal: AbortSignal) {
    const name = `${symbol}-1m-${month}`;
    const response = await request(`${archiveBase}/${symbol}/1m/${name}.zip`, signal);
    if (response.status === 404) return [];
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()), {
      filter: (file) => file.name === `${name}.csv` && file.originalSize <= 20_000_000,
    });
    const csv = files[`${name}.csv`];
    if (!csv) throw new Error("Binance archive does not contain the expected candle CSV.");
    return strFromU8(csv).split(/\r?\n/).filter((line) => line && !line.startsWith("open_time,"))
      .map((line) => decodeRow(symbol, line.split(",")));
  },

  async page(symbol: string, from: number, end: number, signal: AbortSignal) {
    const query = new URLSearchParams({ symbol, interval: "1m",
      startTime: String(from), endTime: String(end - 1), limit: "1000" });
    const response = await request(`${apiBase}klines?${query}`, signal);
    if (!response.ok) throw new Error(`Binance candle endpoint returned HTTP ${response.status}.`);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || !rows.every(Array.isArray)) throw new Error("Invalid Binance candle response.");
    return rows.map((row) => decodeRow(symbol, row)).filter(({ openTime }) => +openTime >= from && +openTime < end);
  },
};
