import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
    NVM3KEY_STACK_APS_FRAME_COUNTER, NVM3KEY_STACK_NONCE_COUNTER, NVM3KEY_STACK_RESTORED_EUI64,
    backupTokens, parseTokens, restoreTokens, serializeTokens, tokenData,
} from "ember-router/tokens";

const EUI64 = "dc8e95fffe828400"; // as ezspGetEui64 reports it, without 0x
const OTHER_EUI64 = "0011223344556677";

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
    return { state, ezsp, tokensManager, restore: backup => restoreTokens(ezsp, backup, signal, tokensManager) };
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
