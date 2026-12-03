import { createRequire } from 'node:module';

// NVM3 token backups of an EmberZNet adapter, in the format of `ember-zli stack token
// backup`: the hex of a token count, followed per token by its NVM3 key (uint32le), size,
// array size and size × array size data bytes. They carry the adapter's identity and its
// outgoing frame counters, e.g. for ViLocal's active sniffing.

// NVM3 keys of the stack tokens (as in zigbee-herdsman's tokensManager)
// outgoing network frame counter, in blocks of NONCE_COUNTER_BLOCK: the token holds the counter >> 12,
// and each time the adapter starts its network it continues at the start of the next block
export const NVM3KEY_STACK_NONCE_COUNTER = 0x0001e563;
export const NVM3KEY_STACK_APS_FRAME_COUNTER = 0x0001e123; // outgoing APS frame counter
export const NVM3KEY_STACK_NODE_DATA = 0x0001ee64; // PAN ID, radio power, channel, node ID, extended PAN ID
export const NVM3KEY_STACK_RESTORED_EUI64 = 0x0001e12a; // the EUI64 the adapter uses (adopted on restore)
export const NONCE_COUNTER_BLOCK = 0x1000; // size of a nonce counter block in the stack tokens

const requireHere = createRequire(import.meta.url);
const requireEmber = createRequire(requireHere.resolve('ember-zli'));
// loaded on first use, so importing the constants and parsers stays light
const emberTokensManager = () => requireEmber('zigbee-herdsman/dist/adapter/ember/adapter/tokensManager.js').EmberTokensManager;

function toBuffer(backup) {
    if (Buffer.isBuffer(backup)) {
        return backup;
    }
    const digits = String(backup).replace(/\s+/g, '');
    if (!/^(?:[\da-f]{2})+$/i.test(digits)) {
        throw new Error('Token backup is not a hex string.');
    }
    return Buffer.from(digits, 'hex');
}

// Parse a token backup (hex string or Buffer) into its tokens: { nvm3Key, size, arraySize, data }
export function parseTokens(backup) {
    const blob = toBuffer(backup);
    if (!blob.length) {
        throw new Error('Not an NVM3 token backup.');
    }
    const tokens = [];
    let offset = 1;
    for (let i = 0; i < blob[0]; i++) {
        if (offset + 6 > blob.length) {
            throw new Error('Token backup is truncated.');
        }
        const nvm3Key = blob.readUInt32LE(offset);
        const size = blob[offset + 4], arraySize = blob[offset + 5];
        offset += 6;
        if (offset + size * arraySize > blob.length) {
            throw new Error('Token backup is truncated.');
        }
        tokens.push({ nvm3Key, size, arraySize, data: blob.subarray(offset, offset + size * arraySize) });
        offset += size * arraySize;
    }
    if (offset !== blob.length) {
        throw new Error('Not an NVM3 token backup.');
    }
    return tokens;
}

// Serialize tokens back into a token backup blob
export function serializeTokens(tokens) {
    return Buffer.concat([
        Buffer.from([tokens.length]),
        ...tokens.map(({ nvm3Key, size, arraySize, data }) => {
            const header = Buffer.alloc(6);
            header.writeUInt32LE(nvm3Key);
            header[4] = size;
            header[5] = arraySize;
            return Buffer.concat([header, data]);
        })
    ]);
}

// The data of the token with the given NVM3 key, or undefined
export function tokenData(tokens, nvm3Key) {
    return tokens.find(token => token.nvm3Key === nvm3Key)?.data;
}

// Back up the adapter's tokens: its EUI64 and the token backup blob
export async function backupTokens(ezsp, signal, tokensManager = emberTokensManager()) {
    signal.throwIfAborted();
    const eui64 = (await ezsp.ezspGetEui64()).replace(/^0x/i, '');
    const backup = await tokensManager.saveTokens(ezsp, Buffer.from(eui64, 'hex').reverse());
    return { eui64, backup };
}

// Restore a token backup (hex string or Buffer) to the adapter it was taken from, e.g.
// the file ViLocal's active sniffing kept up to date. The backup must carry this
// adapter's EUI64, so it can never take over another adapter's identity, and must not
// roll the outgoing network or APS frame counter back, or the network would reject the
// adapter's frames as replays.
export async function restoreTokens(ezsp, backup, signal, tokensManager = emberTokensManager()) {
    signal.throwIfAborted();
    const blob = toBuffer(backup);
    const tokens = parseTokens(blob);

    const eui64 = (await ezsp.ezspGetEui64()).replace(/^0x/i, '');
    const localEui64 = Buffer.from(eui64, 'hex').reverse();
    const backupEui64 = tokenData(tokens, NVM3KEY_STACK_RESTORED_EUI64);
    if (!backupEui64?.equals(localEui64)) {
        const owner = backupEui64 ? Buffer.from(backupEui64).reverse().toString('hex') : 'an unknown adapter';
        throw new Error(`Token backup belongs to ${owner}, not to this adapter ${eui64}.`);
    }

    const counters = [[NVM3KEY_STACK_NONCE_COUNTER, 'network'], [NVM3KEY_STACK_APS_FRAME_COUNTER, 'APS']];
    const current = parseTokens(await tokensManager.saveTokens(ezsp, localEui64));
    for (const [nvm3Key, name] of counters) {
        const from = tokenData(current, nvm3Key)?.readUInt32LE(0), to = tokenData(tokens, nvm3Key)?.readUInt32LE(0);
        if (to === undefined) {
            throw new Error(`Token backup has no outgoing ${name} frame counter.`);
        }
        if (from !== undefined && to < from) {
            throw new Error(`Token backup would roll the outgoing ${name} frame counter back (token ${from} to ${to}); the adapter is ahead of it.`);
        }
    }

    signal.throwIfAborted();
    await tokensManager.restoreTokens(ezsp, blob);
    // restoreTokens only logs tokens it could not write, so read the result back
    const restored = parseTokens(await tokensManager.saveTokens(ezsp, localEui64));
    for (const nvm3Key of [NVM3KEY_STACK_RESTORED_EUI64, ...counters.map(([nvm3Key]) => nvm3Key)]) {
        if (!tokenData(restored, nvm3Key)?.equals(tokenData(tokens, nvm3Key))) {
            throw new Error('The adapter did not take over the token backup.');
        }
    }
    // the outgoing network frame counter the adapter continues at once it starts its network
    const nwkFrameCounter = (tokenData(tokens, NVM3KEY_STACK_NONCE_COUNTER).readUInt32LE(0) + 1) * NONCE_COUNTER_BLOCK;
    return { eui64, nwkFrameCounter };
}
