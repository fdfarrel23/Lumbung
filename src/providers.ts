// Penyedia harga. Fungsi parse dipisah supaya bisa diuji tanpa jaringan.

export interface PriceQuote {
  symbol: string;
  price: number;
  currency: string;
  source: string;
}

const UA =
  "Mozilla/5.0 (compatible; Lumbung/1.0; +https://github.com/fdfarrel23/Lumbung)";

const OUNCE_GRAMS = 31.1034768;

type FetchFn = typeof fetch;

// ---------- Yahoo Finance (saham IDX ".JK", saham US, kurs, emas spot) ----------

export function parseYahooChart(json: any, symbol: string): PriceQuote | null {
  const meta = json?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!meta || !Number.isFinite(price) || price <= 0) return null;
  return {
    symbol,
    price,
    currency: String(meta.currency ?? "USD").toUpperCase(),
    source: "yahoo",
  };
}

export async function fetchYahoo(
  yahooSymbol: string,
  outSymbol: string = yahooSymbol,
  f: FetchFn = fetch,
): Promise<PriceQuote> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSymbol,
  )}?interval=1d&range=1d`;
  const res = await f(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!res.ok) throw new Error(`Yahoo ${yahooSymbol}: HTTP ${res.status}`);
  const quote = parseYahooChart(await res.json(), outSymbol);
  if (!quote) throw new Error(`Yahoo ${yahooSymbol}: respons tidak berisi harga`);
  return quote;
}

export async function fetchUsdIdr(f: FetchFn = fetch): Promise<PriceQuote> {
  const q = await fetchYahoo("USDIDR=X", "USDIDR", f);
  return { ...q, currency: "IDR" };
}

/** Emas spot dalam IDR per gram, dihitung dari futures emas (USD/oz) x kurs. */
export async function fetchGoldSpotIdr(usdIdr: number, f: FetchFn = fetch): Promise<PriceQuote> {
  const q = await fetchYahoo("GC=F", "XAU", f);
  return {
    symbol: "XAU",
    price: (q.price * usdIdr) / OUNCE_GRAMS,
    currency: "IDR",
    source: "yahoo:GC=F*USDIDR",
  };
}
