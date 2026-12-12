import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { BusyKind } from '../../core/life/reply-availability.ts';

const FILE_VERSION = 1;
export const MAX_ITEMS = 500;
export const MAX_ITEM_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 16 * MAX_ITEM_BYTES;

export interface DeferredInboxItem<T> {
  readonly id: string;
  readonly receivedAtMs: number;
  readonly holdReason: BusyKind;
  readonly payload: T;
}

export interface DeferredInboxStore<T extends object> {
  list(): readonly DeferredInboxItem<T>[];
  put(item: DeferredInboxItem<T>): 'inserted' | 'duplicate' | 'full';
  remove(ids: readonly string[]): void;
}

interface DeferredInboxFile<T> {
  version: typeof FILE_VERSION;
  items: DeferredInboxItem<T>[];
}

interface CanonicalItem<T> {
  id: string;
  receivedAtMs: number;
  holdReason: BusyKind;
  payload: T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function invalidFile(file: string, reason: string): Error {
  return new Error(`Invalid deferred inbox file "${file}": ${reason}`);
}

function readCanonicalItem<T extends object>(
  value: unknown,
  file: string,
  index: number,
): DeferredInboxItem<T> {
  const where = `items[${index}]`;
  if (!isRecord(value)) {
    throw invalidFile(file, `${where} must be an object`);
  }
  if (!hasOnlyKeys(value, ['id', 'receivedAtMs', 'holdReason', 'payload'])) {
    throw invalidFile(file, `${where} has an invalid shape`);
  }
  if (typeof value.id !== 'string') {
    throw invalidFile(file, `${where}.id must be a string`);
  }
  if (typeof value.receivedAtMs !== 'number' || !Number.isFinite(value.receivedAtMs)) {
    throw invalidFile(file, `${where}.receivedAtMs must be a finite number`);
  }
  if (value.holdReason !== 'sleep' && value.holdReason !== 'class' && value.holdReason !== 'busy') {
    throw invalidFile(file, `${where}.holdReason has an invalid value`);
  }
  if (!isRecord(value.payload)) {
    throw invalidFile(file, `${where}.payload must be an object`);
  }

  return {
    id: value.id,
    receivedAtMs: value.receivedAtMs,
    holdReason: value.holdReason,
    payload: value.payload as T,
  };
}

function loadItems<T extends object>(file: string): DeferredInboxItem<T>[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidFile(file, 'content is not valid JSON');
  }

  if (!isRecord(parsed) || !hasOnlyKeys(parsed, ['version', 'items'])) {
    throw invalidFile(file, 'root must contain only version and items');
  }
  if (parsed.version !== FILE_VERSION) {
    throw invalidFile(file, `unsupported version (expected ${FILE_VERSION})`);
  }
  if (!Array.isArray(parsed.items)) {
    throw invalidFile(file, 'items must be an array');
  }
  if (parsed.items.length > MAX_ITEMS) {
    throw invalidFile(file, `items must contain at most ${MAX_ITEMS} entries`);
  }

  const ids = new Set<string>();
  const items = parsed.items.map((value, index) => {
    const item = readCanonicalItem<T>(value, file, index);
    if (ids.has(item.id)) {
      throw invalidFile(file, `duplicate id at items[${index}]`);
    }
    ids.add(item.id);
    return item;
  });

  return items;
}

export function canonicalizeNewItem<T extends object>(item: DeferredInboxItem<T>): CanonicalItem<T> {
  if (!isRecord(item)) {
    throw new TypeError('item must be an object');
  }
  if (typeof item.id !== 'string') {
    throw new TypeError('item.id must be a string');
  }
  if (typeof item.receivedAtMs !== 'number' || !Number.isFinite(item.receivedAtMs)) {
    throw new TypeError('item.receivedAtMs must be a finite number');
  }
  if (item.holdReason !== 'sleep' && item.holdReason !== 'class' && item.holdReason !== 'busy') {
    throw new TypeError('item.holdReason has an invalid value');
  }
  if (!isRecord(item.payload)) {
    throw new TypeError('item.payload must be an object');
  }

  return {
    id: item.id,
    receivedAtMs: item.receivedAtMs,
    holdReason: item.holdReason,
    payload: item.payload as T,
  };
}

export function ensureStorageDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

function atomicWrite(file: string, content: string): void {
  const directory = dirname(file);
  ensureStorageDirectory(directory);

  const temporary = join(
    directory,
    `.${basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );

  let created = false;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    created = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    renameSync(temporary, file);
    created = false;

    // Directory fsync is only a durability improvement and is not supported
    // everywhere. It must not turn a completed rename into a reported failure.
    try {
      const directoryFd = openSync(directory, 'r');
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    } catch {
      // Ignore platforms/filesystems that cannot fsync a directory.
    }
  } catch (error) {
    if (created) {
      try {
        unlinkSync(temporary);
      } catch {
        // Preserve the original error.
      }
    }
    throw error;
  }
}

export function createDeferredInboxStore<T extends object>(file: string): DeferredInboxStore<T> {
  const filePath = resolve(file);
  let items = loadItems<T>(filePath);
  const ids = new Set(items.map((item) => item.id));

  function serialize(next: DeferredInboxItem<T>[]): string {
    const payload: DeferredInboxFile<T> = {
      version: FILE_VERSION,
      items: next,
    };
    return JSON.stringify(payload);
  }

  return {
    list(): readonly DeferredInboxItem<T>[] {
      return items
        .map((item, index) => ({ item, index }))
        .sort(
          (left, right) =>
            left.item.receivedAtMs - right.item.receivedAtMs || left.index - right.index,
        )
        .map(({ item }) => ({ ...item }));
    },

    put(item: DeferredInboxItem<T>): 'inserted' | 'duplicate' | 'full' {
      const candidate = canonicalizeNewItem(item);

      if (ids.has(candidate.id)) {
        return 'duplicate';
      }
      if (items.length >= MAX_ITEMS) {
        return 'full';
      }

      const serialized = JSON.stringify(candidate);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_ITEM_BYTES) {
        return 'full';
      }

      const next = [...items, candidate];
      const content = serialize(next);
      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) return 'full';
      atomicWrite(filePath, content);
      items = next;
      ids.add(candidate.id);
      return 'inserted';
    },

    remove(removeIds: readonly string[]): void {
      if (removeIds.length === 0) {
        return;
      }
      for (const id of removeIds) {
        if (typeof id !== 'string') {
          throw new TypeError('remove ids must be strings');
        }
      }

      const toRemove = new Set(removeIds);
      const next = items.filter((item) => !toRemove.has(item.id));
      if (next.length === items.length) {
        return;
      }

      atomicWrite(filePath, serialize(next));
      items = next;
      for (const id of toRemove) {
        ids.delete(id);
      }
    },
  };
}
