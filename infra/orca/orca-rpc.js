// One request to Orca over its own local socket, as its CLI does. Parameters come on stdin, because they
// can hold tokens and arguments are visible in the process list: node -e "$(cat orca-rpc.js)" METHOD < params.json
const fs = require("fs"), net = require("net");
const method = process.argv[1];
const params = fs.readFileSync(0, "utf8");
const meta = JSON.parse(fs.readFileSync(process.env.HOME + "/.config/orca/orca-runtime.json", "utf8"));
const fail = (m) => { console.error("orca-rpc: " + m); process.exit(1); };
const socket = net.connect(meta.transports.find((t) => t.kind === "unix").endpoint);
let buffer = "";
socket.on("connect", () => socket.write(JSON.stringify({ id: "1", authToken: meta.authToken, method, params: JSON.parse(params) }) + "\n"));
socket.on("data", (data) => {
  buffer += data;
  for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) {
    const reply = JSON.parse(buffer.slice(0, end));
    if (reply.ok === undefined) continue;
    if (!reply.ok) fail(JSON.stringify(reply.error));
    process.stdout.write(JSON.stringify(reply.result ?? null) + "\n", () => process.exit(0));
    return;
  }
});
socket.on("error", (e) => fail(e.message));
setTimeout(() => fail("no reply"), 10000);
