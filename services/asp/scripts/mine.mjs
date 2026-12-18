// Fork helper: mines one block per second so deposits gather confirmations (anvil mines on transactions only).
//   node scripts/mine.mjs <rpc-url>
const rpc = process.argv[2] ?? "http://127.0.0.1:8547";
setInterval(() => {
    fetch(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_mine", params: ["0x1"] }),
    }).catch(() => {});
}, 1000);
