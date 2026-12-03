/**
 * An SMTP relay in front of the compose mail catcher (S17), so the mail-fault suite can make Keycloak's
 * own SMTP conversation fail for real. It runs in its own container from `tests/smtp-relay.compose.yml`,
 * never in a deployment, and Keycloak reaches it only while a test has pointed the realm's mail setting
 * at it.
 *
 * It speaks plain SMTP on 2525 and hands every message it accepts to the catcher before it answers, so
 * an accepted message is one the catcher holds. Its fault mode is set over HTTP on 8026:
 *
 * - `pass`: relays the message and answers 250 once the catcher has it.
 * - `reject`: refuses every recipient with 550, so the message is never accepted and nothing is relayed.
 * - `drop`: takes the whole message, relays it, and closes the connection without answering: the
 *   message went out, and the sender never hears so.
 *
 * `GET /log` answers what each mode did since the last `PUT /mode`, so a test can tell the fault fired.
 * Runs on Node's own type stripping: erasable syntax and `node:` imports only.
 */
import { createServer as createHttp } from "node:http";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";

type Mode = "pass" | "reject" | "drop";
const MODES: readonly Mode[] = ["pass", "reject", "drop"];

const upstreamHost = process.env["UPSTREAM_HOST"] ?? "mail";
const upstreamPort = Number(process.env["UPSTREAM_PORT"] ?? "1025");

let mode: Mode = "pass";
let log = { sessions: 0, rejected: 0, relayed: 0, dropped: 0, failed: 0 };

/** Reads CRLF-terminated lines from a socket, one at a time. */
function lines(socket: Socket): () => Promise<string | undefined> {
  let buffer = "";
  let ended = false;
  const waiting: ((line: string | undefined) => void)[] = [];
  const queued: string[] = [];
  const flush = (): void => {
    for (;;) {
      const at = buffer.indexOf("\r\n");
      if (at < 0) break;
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const w = waiting.shift();
      if (w) w(line);
      else queued.push(line);
    }
    if (ended) while (waiting.length) waiting.shift()!(undefined);
  };
  socket.setEncoding("latin1");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    flush();
  });
  const end = (): void => {
    ended = true;
    flush();
  };
  socket.on("end", end);
  socket.on("close", end);
  socket.on("error", end);
  return () => (queued.length ? Promise.resolve(queued.shift()) : ended ? Promise.resolve(undefined) : new Promise((r) => waiting.push(r)));
}

/** Hands one message to the catcher as an SMTP client; throws on any answer that is not the expected one. */
async function relay(from: string, to: string[], data: string[]): Promise<void> {
  const socket = connect(upstreamPort, upstreamHost);
  const next = lines(socket);
  const reply = async (): Promise<string> => {
    for (;;) {
      const line = await next();
      if (line === undefined) throw new Error("the catcher closed the connection");
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) return line;
    }
  };
  const expect = async (code: string, command?: string): Promise<void> => {
    if (command !== undefined) socket.write(`${command}\r\n`);
    const line = await reply();
    if (!line.startsWith(code)) throw new Error(`the catcher answered ${JSON.stringify(line)} to ${command ?? "the greeting"}`);
  };
  try {
    await expect("220");
    await expect("250", "EHLO relay");
    await expect("250", `MAIL FROM:${from}`);
    for (const r of to) await expect("250", `RCPT TO:${r}`);
    await expect("354", "DATA");
    // The lines are still dot-stuffed as they arrived, which is how they go on.
    socket.write(data.map((l) => `${l}\r\n`).join("") + ".\r\n");
    await expect("250");
    socket.write("QUIT\r\n");
  } finally {
    socket.end();
  }
}

async function session(socket: Socket): Promise<void> {
  log.sessions += 1;
  const next = lines(socket);
  const say = (line: string): void => void socket.write(`${line}\r\n`);
  let from = "";
  let to: string[] = [];
  say("220 relay ESMTP test relay");
  for (;;) {
    const line = await next();
    if (line === undefined) return;
    const verb = line.slice(0, 4).toUpperCase();
    if (verb === "EHLO" || verb === "HELO") say("250 relay");
    else if (verb === "MAIL") {
      from = line.slice(line.indexOf(":") + 1).trim();
      to = [];
      say("250 2.1.0 ok");
    } else if (verb === "RCPT") {
      if (mode === "reject") {
        log.rejected += 1;
        say("550 5.7.1 recipient refused by the test relay");
      } else {
        to.push(line.slice(line.indexOf(":") + 1).trim());
        say("250 2.1.5 ok");
      }
    } else if (verb === "DATA") {
      if (!to.length) {
        say("554 5.5.1 no valid recipients");
        continue;
      }
      say("354 end data with <CR><LF>.<CR><LF>");
      const data: string[] = [];
      for (;;) {
        const l = await next();
        if (l === undefined) return;
        if (l === ".") break;
        data.push(l);
      }
      const now = mode;
      try {
        await relay(from, to, data);
      } catch (e) {
        log.failed += 1;
        say(`451 4.3.0 the test relay could not hand the message on: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (now === "drop") {
        log.dropped += 1;
        socket.destroy();
        return;
      }
      log.relayed += 1;
      say("250 2.0.0 accepted");
    } else if (verb === "RSET") {
      from = "";
      to = [];
      say("250 2.0.0 ok");
    } else if (verb === "NOOP") say("250 2.0.0 ok");
    else if (verb === "QUIT") {
      say("221 2.0.0 bye");
      socket.end();
      return;
    } else say("502 5.5.2 not implemented");
  }
}

createServer((socket) => {
  socket.on("error", () => undefined);
  session(socket).catch(() => socket.destroy());
}).listen(2525, "0.0.0.0");

createHttp((req, res) => {
  const answer = (status: number, value: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (req.method === "GET" && req.url === "/log") return answer(200, { mode, ...log });
  if (req.method === "GET" && req.url === "/ready") return answer(200, { ready: true });
  if (req.method === "PUT" && req.url === "/mode") {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const wanted = (JSON.parse(body || "{}") as { mode?: string }).mode;
      if (!MODES.includes(wanted as Mode)) return answer(400, { error: `mode must be one of ${MODES.join(", ")}` });
      mode = wanted as Mode;
      log = { sessions: 0, rejected: 0, relayed: 0, dropped: 0, failed: 0 };
      answer(200, { mode });
    });
    return;
  }
  answer(404, { error: "not found" });
}).listen(8026, "0.0.0.0");
