import assert from 'node:assert/strict';
import test from 'node:test';
import { readWindow, windowGroup } from '../src/windows.ts';

test('a program opened alongside Codex keeps its own name and stays out of the browser shortcut', () => {
  const editor = readWindow({ id: 'w1', title: 'Preview', app: 'other', executable: 'Sketch.exe' });
  assert.equal(editor.name, 'Sketch.exe');
  assert.equal(windowGroup(editor.app), 'other');
  assert.equal(windowGroup(readWindow({ id: 'w2', title: 'Docs', app: 'edge' }).app), 'browser');
  assert.equal(readWindow({ id: 'w3', title: 'Unknown', app: 'not-granted' }), undefined);
});
