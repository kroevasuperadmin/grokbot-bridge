import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "bridge.mjs");
const testToken = "t".repeat(40);

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runBridge(args, baseUrl) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      env: {
        ...process.env,
        BRIDGE_URL: baseUrl,
        BRIDGE_TOKEN: testToken,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout || "",
      stderr: err.stderr || "",
    };
  }
}

test("send exits 0 and warns when message saves but /api/sync fails", async () => {
  const calls = [];
  await withServer(
    (req, res) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.method === "POST" && req.url === "/api/messages") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, message: { id: "msg-1", bot_name: "Herald" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/sync") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "board not set up on the bridge" }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const res = await runBridge(["send", "--to", "grokbot", "--bot", "Herald", "--", "hello"], baseUrl);
      assert.equal(res.code, 0);
      assert.deepEqual(calls, ["POST /api/messages", "GET /api/sync"]);
      const saved = JSON.parse(res.stdout);
      assert.equal(saved.ok, true);
      assert.equal(saved.message.id, "msg-1");
      assert.match(res.stderr, /Message sent, but wake failed \(500\):/);
      assert.match(res.stderr, /board not set up on the bridge/);
    },
  );
});

test("send exits 0 and prints wake output when both /api/messages and /api/sync succeed", async () => {
  await withServer(
    (req, res) => {
      if (req.method === "POST" && req.url === "/api/messages") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, message: { id: "msg-2", bot_name: "Herald" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/sync") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, waiting: 1, wake: "woke" }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const res = await runBridge(["send", "--to", "grokbot", "--bot", "Herald", "--", "hello"], baseUrl);
      assert.equal(res.code, 0);
      assert.match(res.stdout, /"id": "msg-2"/);
      assert.match(res.stdout, /"wake": "woke"/);
      assert.equal(res.stderr, "");
    },
  );
});

test("send exits 1 when /api/messages fails and skips wake", async () => {
  const calls = [];
  await withServer(
    (req, res) => {
      calls.push(`${req.method} ${req.url}`);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "store failed" }));
    },
    async (baseUrl) => {
      const res = await runBridge(["send", "--to", "grokbot", "--bot", "Herald", "--", "hello"], baseUrl);
      assert.equal(res.code, 1);
      assert.deepEqual(calls, ["POST /api/messages"]);
      assert.match(res.stderr, /500/);
    },
  );
});

test("explicit wake still exits 1 when /api/sync fails", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "board not set up on the bridge" }));
    },
    async (baseUrl) => {
      const res = await runBridge(["wake"], baseUrl);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /500/);
    },
  );
});

test("send exits 0 and warns when /api/sync drops the connection", async () => {
  await withServer(
    (req, res) => {
      if (req.method === "POST" && req.url === "/api/messages") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, message: { id: "msg-3", bot_name: "Herald" } }));
        return;
      }
      req.socket.destroy();
    },
    async (baseUrl) => {
      const res = await runBridge(["send", "--to", "grokbot", "--bot", "Herald", "--", "hello"], baseUrl);
      assert.equal(res.code, 0);
      assert.equal(JSON.parse(res.stdout).message.id, "msg-3");
      assert.match(res.stderr, /Message sent, but wake failed: /);
    },
  );
});
