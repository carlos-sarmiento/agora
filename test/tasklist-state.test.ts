import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

interface CheckboxStub {
  checked: boolean;
  disabled: boolean;
  listeners: Record<string, () => void>;
  addEventListener(type: string, listener: () => void): void;
  removeAttribute(name: string): void;
}

function checkbox(checked: boolean): CheckboxStub {
  return {
    checked,
    disabled: true,
    listeners: {},
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
    removeAttribute(name) {
      if (name === 'disabled') this.disabled = false;
    },
  };
}

async function runTaskListClient(
  initial: boolean[],
  sourceHash: string,
  stored: string | null,
): Promise<{ boxes: CheckboxStub[]; storage: Map<string, string>; key: string }> {
  const script = await readFile(new URL('../public/site.js', import.meta.url), 'utf8');
  const boxes = initial.map(checkbox);
  const key = 'agora:markdown-task-state:v1:project/tasks.md';
  const storage = new Map<string, string>();
  if (stored !== null) storage.set(key, stored);

  const taskRoot = {
    getAttribute(name: string) {
      if (name === 'data-task-list-state') return 'project/tasks.md';
      if (name === 'data-task-list-hash') return sourceHash;
      return null;
    },
    querySelectorAll() {
      return boxes;
    },
  };
  const document = {
    documentElement: { classList: { toggle: () => false } },
    querySelector(selector: string) {
      return selector === '[data-task-list-state]' ? taskRoot : null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
  };

  runInNewContext(script, {
    Array,
    JSON,
    Map,
    Number,
    Set,
    URL,
    document,
    localStorage: {
      getItem(storageKey: string) {
        return storage.get(storageKey) ?? null;
      },
      setItem(storageKey: string, value: string) {
        storage.set(storageKey, value);
      },
    },
    location: { href: 'https://agora.example/project/tasks.md', pathname: '/project/tasks.md' },
    navigator: {},
    setTimeout,
    window: {},
  });

  return { boxes, storage, key };
}

describe('Markdown task list browser state', () => {
  it('restores checked indexes and saves changes', async () => {
    const { boxes, storage, key } = await runTaskListClient(
      [true, false, true],
      'same-hash',
      JSON.stringify({ hash: 'same-hash', checked: [1] }),
    );

    expect(boxes.map((box) => box.checked)).toEqual([false, true, false]);
    expect(boxes.every((box) => !box.disabled)).toBe(true);

    boxes[0]!.checked = true;
    boxes[0]!.listeners.change!();
    expect(JSON.parse(storage.get(key)!)).toEqual({
      hash: 'same-hash',
      checked: [0, 1],
    });
  });

  it('clears all saved checkboxes when the source hash changes', async () => {
    const { boxes, storage, key } = await runTaskListClient(
      [true, true, false],
      'new-hash',
      JSON.stringify({ hash: 'old-hash', checked: [0, 2] }),
    );

    expect(boxes.map((box) => box.checked)).toEqual([false, false, false]);
    expect(JSON.parse(storage.get(key)!)).toEqual({ hash: 'new-hash', checked: [] });
  });

  it('uses the Markdown-authored states when no browser state exists yet', async () => {
    const { boxes, storage } = await runTaskListClient(
      [false, true, false],
      'first-hash',
      null,
    );

    expect(boxes.map((box) => box.checked)).toEqual([false, true, false]);
    expect(storage.size).toBe(0);
  });
});
