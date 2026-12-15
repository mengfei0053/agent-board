import http from "node:http";
import https from "node:https";

export type NotificationHttpRequest = {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
};

export type NotificationHttpResponse = {
  statusCode: number;
  body: string;
};

export type NotificationHttpTransport = (
  req: NotificationHttpRequest,
) => Promise<NotificationHttpResponse>;

const MAX_RESPONSE_BYTES = 16 * 1024;
const USER_AGENT = "agent-board-notifications/1.0";

/** Strip credentials and query string so URLs can be logged safely. */
export function safeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "(invalid-url)";
  }
}

/**
 * Direct Node http/https JSON transport:
 * - Always sends an explicit Content-Length (required by desknotify's HTTP/1.0 server).
 * - Never routes loopback requests through HTTP_PROXY/HTTPS_PROXY.
 * - Caps response body size and enforces a hard timeout.
 */
export function sendNotificationHttp(
  req: NotificationHttpRequest,
): Promise<NotificationHttpResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      reject(new Error("invalid notification URL"));
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error("notification URL must use http or https"));
      return;
    }

    const payload = req.body !== undefined ? Buffer.from(req.body, "utf8") : undefined;
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/plain;q=0.9, */*;q=0.1",
      ...(req.headers || {}),
    };
    if (payload !== undefined) {
      headers["Content-Length"] = String(payload.length);
    }

    const client = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const clientReq = client.request(
      parsed,
      {
        method: req.method,
        headers,
        timeout: req.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (received >= MAX_RESPONSE_BYTES) return;
          const remaining = MAX_RESPONSE_BYTES - received;
          chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
          received += Math.min(buf.length, remaining);
        });
        res.on("end", () => {
          finish(() =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });
        res.on("error", (err) => {
          finish(() => reject(err));
        });
      },
    );

    clientReq.on("timeout", () => {
      clientReq.destroy(new Error(`request timed out after ${req.timeoutMs}ms`));
    });
    clientReq.on("error", (err) => {
      finish(() => reject(err));
    });

    if (payload !== undefined) {
      clientReq.write(payload);
    }
    clientReq.end();
  });
}
