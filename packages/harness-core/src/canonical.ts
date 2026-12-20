import { createHash } from "node:crypto";
import type { JsonValue } from "../../harness-contracts/src/index.ts";

function canonicalizeInternal(value: unknown, path: string, seen: Set<object>): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError(`${path}: number must be finite`);
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol" || value === undefined) {
		throw new TypeError(`${path}: value is not JSON serializable`);
	}
	if (Array.isArray(value)) {
		if (seen.has(value)) throw new TypeError(`${path}: cyclic value`);
		seen.add(value);
		const result = value.map((item, index) => canonicalizeInternal(item, `${path}[${index}]`, seen));
		seen.delete(value);
		return result;
	}
	if (typeof value === "object") {
		if (seen.has(value)) throw new TypeError(`${path}: cyclic value`);
		seen.add(value);
		const result: Record<string, JsonValue> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const child = (value as Record<string, unknown>)[key];
			if (child === undefined) throw new TypeError(`${path}.${key}: undefined is not allowed`);
			result[key] = canonicalizeInternal(child, `${path}.${key}`, seen);
		}
		seen.delete(value);
		return result;
	}
	throw new TypeError(`${path}: unsupported value`);
}

export function canonicalize(value: unknown): JsonValue {
	return canonicalizeInternal(value, "$", new Set<object>());
}

export function stableStringify(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

export function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Hash the same canonical JSON as stableStringify without cloning the entire
 * object graph and allocating a second complete JSON string. */
function canonicalSha256(value: unknown): string {
	const hash = createHash("sha256");
	const seen = new Set<object>();
	let pending = "";
	const write = (part: string) => {
		pending += part;
		if (pending.length >= 64 * 1024) {
			hash.update(pending);
			pending = "";
		}
	};
	const arrayIndex = (key: string): number | undefined => {
		const number = Number(key);
		return Number.isInteger(number) && number >= 0 && number < 4_294_967_295 && String(number) === key
			? number
			: undefined;
	};
	const visit = (item: unknown, path: string): void => {
		if (item === null || typeof item === "string" || typeof item === "boolean") {
			write(JSON.stringify(item));
			return;
		}
		if (typeof item === "number") {
			if (!Number.isFinite(item)) throw new TypeError(`${path}: number must be finite`);
			write(JSON.stringify(Object.is(item, -0) ? 0 : item));
			return;
		}
		if (typeof item === "bigint" || typeof item === "function" || typeof item === "symbol" || item === undefined)
			throw new TypeError(`${path}: value is not JSON serializable`);
		if (typeof item !== "object") throw new TypeError(`${path}: unsupported value`);
		if (seen.has(item)) throw new TypeError(`${path}: cyclic value`);
		if (Array.isArray(item) && Object.getPrototypeOf(item) !== Array.prototype) {
			// Array.map uses Symbol.species for subclasses and cross-realm arrays.
			write(JSON.stringify(canonicalizeInternal(item, path, seen)));
			return;
		}
		if (!Array.isArray(item)) {
			const keys = Object.keys(item);
			// JSON.stringify changes enumeration order for integer keys and the
			// canonical object's __proto__ assignment has special semantics. Use
			// the original algorithm for those uncommon shapes, including getters.
			if (keys.some((key) => key === "__proto__" || arrayIndex(key) !== undefined)) {
				write(JSON.stringify(canonicalizeInternal(item, path, seen)));
				return;
			}
		}
		seen.add(item);
		if (Array.isArray(item)) {
			write("[");
			const length = item.length;
			for (let index = 0; index < length; index++) {
				if (index) write(",");
				if (index in item) visit(item[index], `${path}[${index}]`);
				else write("null"); // Array.map/JSON.stringify preserve sparse holes this way.
			}
			write("]");
		} else {
			const object = item as Record<string, unknown>;
			const keys = Object.keys(object).sort();
			write("{");
			let first = true;
			for (const key of keys) {
				const child = object[key];
				if (child === undefined) throw new TypeError(`${path}.${key}: undefined is not allowed`);
				if (!first) write(",");
				first = false;
				write(JSON.stringify(key));
				write(":");
				visit(child, `${path}.${key}`);
			}
			write("}");
		}
		seen.delete(item);
	};
	visit(value, "$");
	if (pending) hash.update(pending);
	return hash.digest("hex");
}

export function contentHash(value: unknown): string {
	return `sha256:${canonicalSha256(value)}`;
}

export function deterministicId(prefix: string, value: unknown, length = 24): string {
	if (!/^[a-z][a-z0-9-]*$/.test(prefix)) throw new TypeError("prefix must be lowercase kebab-case");
	if (!Number.isSafeInteger(length) || length < 8 || length > 64) throw new TypeError("length must be 8..64");
	return `${prefix}_${sha256Hex(stableStringify(value)).slice(0, length)}`;
}

export function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && ArrayBuffer.isView(value)) return value;
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
	}
	return value;
}
