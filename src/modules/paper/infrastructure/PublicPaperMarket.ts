import Big from "big.js";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { validateClosedCandle } from "@/src/modules/market/domain/CandleValidation";
import { MARKET_INTERVAL_MILLISECONDS, type MarketInterval } from "@/src/shared/domain/MarketInterval";
import type { PaperQuote } from "../domain/AdvancePaperTest";

const address = "https://data-api.binance.vision/api/v3/";
type MarketFetch = (url: string, init?: RequestInit) => Promise<Response>;

export class PublicPaperMarket {
  private cache = new Map<string, { boundary: number; candles: Candle[] }>();
  constructor(private readonly request: MarketFetch = fetch, private readonly now = Date.now) {}

  private async get(path: string) {
    const response = await this.request(address + path, {
      method: "GET", headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(7_000),
    });
    const date = response.headers.get("date");
    const timestamp = date ? Date.parse(date) : NaN;
    if (!response.ok) throw new Error(`Public market data returned HTTP ${response.status}`);
    if (!Number.isFinite(timestamp) || Math.abs(this.now() - timestamp) > 15_000)
      throw new Error("Public market data timestamp is stale");
    const data: unknown = await response.json();
    return { data, timestamp };
  }

  private assertSymbol(symbol: string) {
    if (!/^[A-Z0-9]{2,20}USDC$/.test(symbol)) throw new Error("Invalid paper market symbol");
  }

  async quote(symbol: string): Promise<PaperQuote> {
    this.assertSymbol(symbol);
    const { data, timestamp } = await this.get(`ticker/bookTicker?symbol=${symbol}`);
    const value = data as { symbol?: string; bidPrice?: string; askPrice?: string };
    if (value?.symbol !== symbol || typeof value.bidPrice !== "string" || typeof value.askPrice !== "string" ||
        new Big(value.bidPrice).lte(0) || new Big(value.askPrice).lt(value.bidPrice))
      throw new Error("Public book ticker is malformed");
    return { bid: value.bidPrice, ask: value.askPrice, observedAt: new Date(timestamp) };
  }

  async candles(symbol: string, interval: MarketInterval, through = this.now()): Promise<Candle[]> {
    this.assertSymbol(symbol);
    const ms = MARKET_INTERVAL_MILLISECONDS[interval];
    const boundary = Math.floor(through / ms) * ms;
    const key = `${symbol}:${interval}`;
    const cached = this.cache.get(key);
    if (cached?.boundary === boundary) return cached.candles;
    const { data, timestamp } = await this.get(
      `klines?symbol=${symbol}&interval=${interval}&limit=1000&endTime=${boundary - 1}`,
    );
    if (!Array.isArray(data)) throw new Error("Public candles are malformed");
    const candles: Candle[] = [];
    for (const row of data) {
      if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || !Number.isSafeInteger(row[6]) ||
          row[6] !== row[0] + ms - 1 || row[0] % ms !== 0 ||
          [1,2,3,4,5,7].some(i => typeof row[i] !== "string"))
        throw new Error("Public candle is malformed");
      if (row[6] + 1 > timestamp) continue;
      const candle: Candle = {
        id: `${key}:${row[0]}`, pairSymbol: symbol, interval, openTime: new Date(row[0]),
        closeTime: new Date(row[6]), open: row[1], high: row[2], low: row[3], close: row[4],
        volume: row[5], quoteVolume: row[7], trades: row[8], isClosed: true, source: "BINANCE",
        receivedAt: new Date(timestamp),
      };
      validateClosedCandle(candle);
      if (candles.length && candle.openTime.getTime() !== candles.at(-1)!.openTime.getTime() + ms)
        throw new Error("Public candle stream is not contiguous");
      candles.push(candle);
    }
    if (candles.at(-1)?.openTime.getTime() === boundary - ms)
      this.cache.set(key, { boundary, candles });
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value!);
    return candles;
  }
}
