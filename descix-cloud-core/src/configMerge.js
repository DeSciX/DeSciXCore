/**
 * The config-layer merge rule: pure, no I/O, no Node-only imports, so a Cloudflare
 * Worker can bundle it. CloudConfig._mergeConfig and the edge Worker both consume
 * this one owner.
 *
 * Rule: first write wins. A key already set on the target (anything other than
 * undefined or null) is never overwritten, so the more-specific layer is merged
 * FIRST. A layer value of null still counts as a write candidate like any other
 * value, but a null already on the target counts as unset. Keys starting with `_`
 * are skipped. A string value of a boolean key becomes `value === 'true'`.
 * Values are taken as is (nested objects by reference, not deep-merged).
 */

/**
 * Merge one layer into `target` in place.
 * @param {object} target
 * @param {object} layer
 * @param {readonly string[]} booleanKeys  config-schema.json boolean_keys.keys
 * @returns {object} target
 */
export function mergeConfigInto(target, layer, booleanKeys = []) {
    for (const [key, value] of Object.entries(layer)) {
        if (key.startsWith('_')) continue;
        if (target[key] === undefined || target[key] === null) {
            target[key] = booleanKeys.includes(key) && typeof value === 'string'
                ? value === 'true'
                : value;
        }
    }
    return target;
}

/**
 * Merge layers, most specific FIRST, into a fresh object.
 * @param {ReadonlyArray<object>} layers
 * @param {readonly string[]} [booleanKeys]
 * @returns {object}
 */
export function mergeConfigLayers(layers, booleanKeys = []) {
    const out = {};
    for (const layer of layers) mergeConfigInto(out, layer, booleanKeys);
    return out;
}
