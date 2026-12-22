export class Throttled extends Error {
  constructor(readonly until: number) {
    super("API rate limit");
  }
}

export function retryTime(headers: Headers, now = Date.now()) {
  const value = headers.get("retry-after")?.trim();
  if (value) {
    const time = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
    if (Number.isFinite(time) && time > now) return time;
  }
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > now / 1000) return reset * 1000;
  return now + 15 * 60_000;
}

// One queue per API. Reserve request slots before yielding so concurrent readers
// share the same pace. Never automatically replay a write after a network error.
export class Gate {
  private next = 0;
  private blocked = 0;
  constructor(private spacing: number) {}
  async request(url: URL | string, init: RequestInit, transport: typeof fetch = fetch) {
    for (let attempt = 0; ; attempt++) {
      const start = Math.max(this.next, Date.now());
      this.next = start + this.spacing;
      if (start > Date.now()) await Bun.sleep(Math.max(0, start - Date.now()));
      if (this.blocked > Date.now()) throw new Throttled(this.blocked);
      const response = await transport(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(45_000),
      });
      if (response.status === 429) {
        this.blocked = retryTime(response.headers);
        await response.body?.cancel();
        throw new Throttled(this.blocked);
      }
      if (response.headers.get("x-ratelimit-remaining") === "0") {
        this.blocked = retryTime(response.headers);
      }
      if ((init.method ?? "GET") !== "GET" || ![502, 503, 504].includes(response.status) || attempt >= 2)
        return response;
      await response.body?.cancel();
      const wait = response.headers.has("retry-after")
        ? retryTime(response.headers) - Date.now()
        : 1000 * 2 ** attempt;
      if (wait > 30000) throw new Throttled(Date.now() + wait);
      await Bun.sleep(Math.max(wait, 0));
    }
  }
}

export async function boundedBody(response: Response, maxBytes: number) {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Invalid file response");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error("Receipt size limit exceeded");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  if (!length) throw new Error("Empty file");
  return Buffer.concat(chunks, length);
}
