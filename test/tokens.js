import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    NVM3KEY_STACK_APS_FRAME_COUNTER, NVM3KEY_STACK_KEYS, NVM3KEY_STACK_NODE_DATA, NVM3KEY_STACK_NONCE_COUNTER, NVM3KEY_STACK_RESTORED_EUI64,
    backupRollback, backupTokens, counterRollback, parseTokens, restoreTokens, serializeTokens, tokenData, tokenNetwork,
} from "ember-router/tokens";

const EUI64 = "dc8e95fffe828400"; // as ezspGetEui64 reports it, without 0x
const OTHER_EUI64 = "0011223344556677";

const NETWORK_KEY = "00112233445566778899aabbccddeeff"; // made up

function uint32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
}

// a token backup blob as saveTokens writes it
function blob({ eui64 = EUI64, nonce = 7300, aps = 30 } = {}) {
    return serializeTokens([
        { nvm3Key: NVM3KEY_STACK_RESTORED_EUI64, size: 8, arraySize: 1, data: Buffer.from(eui64, "hex").reverse() },
        { nvm3Key: NVM3KEY_STACK_NONCE_COUNTER, size: 4, arraySize: 1, data: uint32(nonce) },
        { nvm3Key: NVM3KEY_STACK_APS_FRAME_COUNTER, size: 4, arraySize: 1, data: uint32(aps) },
    ]);
}

// the node data and network key tokens of an adapter joined to PAN 0x8cde on channel 19, as a router with node ID 0x1234
function networkTokens({ panId = 0x8cde, channel = 19, networkKey = NETWORK_KEY, keySequenceNumber = 0 } = {}) {
    const nodeData = Buffer.alloc(16);
    nodeData.writeUInt16LE(panId, 0);
    nodeData.writeInt8(5, 2); // radio power
    nodeData[3] = channel;
    nodeData[4] = 2; // stack profile
    nodeData[5] = 2; // router
    nodeData.writeUInt16LE(0x1234, 6);
    return [
        { nvm3Key: NVM3KEY_STACK_NODE_DATA, size: 16, arraySize: 1, data: nodeData },
        { nvm3Key: NVM3KEY_STACK_KEYS, size: 17, arraySize: 1, data: Buffer.concat([Buffer.from(networkKey, "hex"), Buffer.from([keySequenceNumber])]) },
    ];
}

// a fake adapter whose tokens restoreTokens replaces, unless the restore is ignored
function adapter(current, { ignoreRestore = false } = {}) {
    const state = { tokens: current, restored: undefined };
    const ezsp = { ezspGetEui64: async () => `0x${EUI64}` };
    const tokensManager = {
        saveTokens: async () => state.tokens,
        restoreTokens: async (_ezsp, tokens) => {
            state.restored = tokens;
            if (!ignoreRestore) {
                state.tokens = tokens;
            }
        },
    };
    const signal = new AbortController().signal;
    return { state, ezsp, tokensManager, restore: (backup, options) => restoreTokens(ezsp, backup, signal, tokensManager, options) };
}

test("parseTokens reads a backup as hex or Buffer, and serializeTokens writes it back", () => {
    const tokens = parseTokens(`${blob().toString("hex")}\n`);
    assert.deepEqual(tokens.map(({ nvm3Key, size, arraySize }) => [nvm3Key, size, arraySize]),
        [[NVM3KEY_STACK_RESTORED_EUI64, 8, 1], [NVM3KEY_STACK_NONCE_COUNTER, 4, 1], [NVM3KEY_STACK_APS_FRAME_COUNTER, 4, 1]]);
    assert.equal(tokenData(tokens, NVM3KEY_STACK_RESTORED_EUI64).toString("hex"), "008482feff958edc"); // on-wire order
    assert.equal(tokenData(tokens, NVM3KEY_STACK_NONCE_COUNTER).readUInt32LE(0), 7300);
    assert.equal(tokenData(tokens, 0x12345678), undefined);
    assert.deepEqual(serializeTokens(parseTokens(blob())), blob());
    tokenData(tokens, NVM3KEY_STACK_NONCE_COUNTER).writeUInt32LE(7301); // data can be changed in place
    assert.deepEqual(serializeTokens(tokens), blob({ nonce: 7301 }));
});

test("parseTokens rejects anything but a complete token backup", () => {
    assert.throws(() => parseTokens(""), /not a hex string/);
    assert.throws(() => parseTokens("abc"), /not a hex string/);
    assert.throws(() => parseTokens(Buffer.alloc(0)), /Not an NVM3 token backup/);
    assert.throws(() => parseTokens(blob().subarray(0, -1)), /truncated/);
    assert.throws(() => parseTokens(Buffer.concat([blob(), Buffer.from([0])])), /Not an NVM3 token backup/);
});

test("importing the tokens module does not load the Zigbee stack", () => {
    const script = "await import('ember-router/tokens'); const { createRequire } = await import('node:module');"
        + " console.log(Object.keys(createRequire(import.meta.url).cache).some(path => path.includes('zigbee-herdsman')));";
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(result.stdout.trim(), "false", result.stderr);
});

test("backupTokens saves the tokens for the adapter's EUI64", async () => {
    const { ezsp, tokensManager } = adapter(blob());
    let localEui64;
    tokensManager.saveTokens = async (_ezsp, eui64) => {
        localEui64 = eui64;
        return blob();
    };
    const { eui64, backup } = await backupTokens(ezsp, new AbortController().signal, tokensManager);
    assert.equal(eui64, EUI64);
    assert.equal(localEui64.toString("hex"), "008482feff958edc");
    assert.deepEqual(backup, blob());
});

test("restores a backup of this adapter with counters at or ahead of the adapter's", async () => {
    const { state, restore } = adapter(blob({ nonce: 7266, aps: 3 }));
    const backup = blob({ nonce: 7300, aps: 30 });
    // the token holds the counter's block: the adapter continues at the start of the next one
    assert.deepEqual(await restore(`${backup.toString("hex")}\n`), { eui64: EUI64, nwkFrameCounter: (7300 + 1) * 4096 });
    assert.deepEqual(state.restored, backup);

    const same = adapter(blob());
    await same.restore(blob()); // nothing to roll back
    assert.deepEqual(same.state.restored, blob());
});

test("refuses another adapter's backup, so it never takes over its identity", async () => {
    const { state, restore } = adapter(blob());
    await assert.rejects(restore(blob({ eui64: OTHER_EUI64 })), new RegExp(`belongs to ${OTHER_EUI64}, not to this adapter ${EUI64}`));
    assert.equal(state.restored, undefined);
});

test("refuses to roll an outgoing frame counter back", async () => {
    for (const [backup, name] of [[{ nonce: 7299 }, "network"], [{ aps: 29 }, "APS"]]) {
        const { state, restore } = adapter(blob());
        await assert.rejects(restore(blob(backup)), new RegExp(`roll the outgoing ${name} frame counter back`));
        assert.equal(state.restored, undefined);
    }
});

test("restores a backup that rolls a counter back only when forced, and says which", async () => {
    const { state, restore } = adapter(blob({ nonce: 7300, aps: 30 }));
    const backup = blob({ nonce: 7299, aps: 30 });
    await assert.rejects(restore(backup), error => error.code === "COUNTER_ROLLBACK" && /(token 7300 to 7299)/.test(error.message));
    assert.equal(state.restored, undefined);
    assert.deepEqual(await restore(backup, { force: true }),
        { eui64: EUI64, nwkFrameCounter: (7299 + 1) * 4096, rolledBack: { name: "network", from: 7300, to: 7299 } });
    assert.deepEqual(state.restored, backup);
});

test("forcing a restore never takes over another adapter's identity", async () => {
    const { state, restore } = adapter(blob());
    await assert.rejects(restore(blob({ eui64: OTHER_EUI64, nonce: 9000 }), { force: true }), /belongs to/);
    assert.equal(state.restored, undefined);
});

test("counterRollback names the first outgoing frame counter that would go down", () => {
    const tokens = options => parseTokens(blob(options));
    assert.deepEqual(counterRollback(tokens({ nonce: 9515 }), tokens({ nonce: 9514 })), { name: "network", from: 9515, to: 9514 });
    assert.deepEqual(counterRollback(tokens({ aps: 30 }), tokens({ aps: 29 })), { name: "APS", from: 30, to: 29 });
    assert.equal(counterRollback(tokens(), tokens()), undefined); // the same counters
    assert.equal(counterRollback(tokens({ nonce: 9514, aps: 29 }), tokens({ nonce: 9515, aps: 30 })), undefined); // ahead
});

test("backupRollback finds a backup of the same adapter that is ahead of a new one, e.g. the file ViLocal kept up to date", () => {
    // ViLocal kept the file at block 9515, while the adapter itself is still at 9514 (nothing restored since)
    const kept = blob({ nonce: 9515 }).toString("hex");
    assert.deepEqual(backupRollback(kept, blob({ nonce: 9514 })), { name: "network", from: 9515, to: 9514 });
    assert.equal(backupRollback(kept, blob({ nonce: 9516 })), undefined); // the adapter ran as a router since
    assert.equal(backupRollback(kept, blob({ nonce: 9515 })), undefined); // restored, but not started since
    assert.equal(backupRollback(blob({ eui64: OTHER_EUI64, nonce: 9999 }).toString("hex"), blob()), undefined); // another adapter
    assert.equal(backupRollback("not a token backup", blob()), undefined);
});

test("refuses input that is not a token backup", async () => {
    const { state, restore } = adapter(blob());
    await assert.rejects(restore("not hex"), /not a hex string/);
    await assert.rejects(restore("0100"), /truncated/);
    assert.equal(state.restored, undefined);
});

test("reports a restore the adapter did not take over", async () => {
    const { restore } = adapter(blob({ nonce: 7266 }), { ignoreRestore: true });
    await assert.rejects(restore(blob()), /did not take over the token backup/);
});

test("tokenNetwork reads the PAN ID, channel and network key of the network the tokens hold", () => {
    assert.deepEqual(tokenNetwork(networkTokens({ keySequenceNumber: 1 })),
        { panId: 0x8cde, channel: 19, networkKey: Buffer.from(NETWORK_KEY, "hex"), keySequenceNumber: 1 });
    // without a key, e.g. if the adapter could not export it
    assert.deepEqual(tokenNetwork(networkTokens().slice(0, 1)), { panId: 0x8cde, channel: 19 });
    assert.deepEqual(tokenNetwork(networkTokens({ networkKey: "00".repeat(16) })), { panId: 0x8cde, channel: 19 });
    // no network, as after a reset
    assert.equal(tokenNetwork(networkTokens({ panId: 0xffff, channel: 0 })), undefined);
    assert.equal(tokenNetwork(parseTokens(blob())), undefined);
});

test("tokens --from shows a backup's adapter and network, and its key only when asked for", t => {
    const dir = mkdtempSync(join(tmpdir(), "ember-router-tokens-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "backup.nvm3");
    writeFileSync(file, serializeTokens([...parseTokens(blob()), ...networkTokens()]).toString("hex"));
    const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../index.js", import.meta.url)), "tokens", ...args], { encoding: "utf8" });

    const shown = cli("--from", file);
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout, "");
    assert.equal(shown.stderr, `Adapter EUI64: ${EUI64}\nNetwork: PAN 0x8cde on channel 19.\n`);

    const withKey = cli("--from", file, "--show-network-key");
    assert.equal(withKey.status, 0, withKey.stderr);
    assert.equal(withKey.stdout, "");
    assert.equal(withKey.stderr, `${shown.stderr}Network key: ${NETWORK_KEY} (key sequence number 0). Keep it private.\n`);

    const conflict = cli("--from", file, "-o", join(dir, "copy.nvm3"));
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /--from shows a token backup instead of the adapter/);
});
