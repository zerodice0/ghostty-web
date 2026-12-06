import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Terminal } from './terminal';
import { createIsolatedTerminal } from './test-helpers';

let term: Terminal;
let host: HTMLDivElement;
let editor: HTMLTextAreaElement;
let view: HTMLElement;
let received: string[];

beforeEach(async () => {
  host = document.createElement('div');
  document.body.appendChild(host);
  term = await createIsolatedTerminal({ cols: 40, rows: 10 });
  term.open(host);
  term.focus();
  editor = term.textarea!;
  view = host.querySelector('.ghostty-composition-view')!;
  received = [];
  term.onData((data) => received.push(data));
});

afterEach(() => {
  term.dispose();
  host.remove();
});

function composition(stage: 'start' | 'update' | 'end', data = '', target: HTMLElement = editor) {
  const event = new CompositionEvent(`composition${stage}`, { bubbles: true });
  // Happy DOM leaves data null even when set in the constructor init.
  Object.defineProperty(event, 'data', { value: data });
  target.dispatchEvent(event);
}

function edit(type: string, data: string | null, value?: string, isComposing = false) {
  const init = { bubbles: true, inputType: type, data, isComposing };
  if (editor.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) {
    if (value !== undefined) editor.value = value;
    editor.dispatchEvent(new InputEvent('input', init));
  }
}

function key(key: string, code: string, keyCode = 0, isComposing = false) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    key,
    code,
    isComposing,
  });
  Object.defineProperty(event, 'keyCode', { value: keyCode });
  return editor.dispatchEvent(event);
}

function preedit(text: string) {
  composition('update', text);
  edit('insertCompositionText', text, text, true);
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('IME replay', () => {
  test('desktop shows each provisional syllable and sends once across either final edit order', async () => {
    composition('start');
    for (const text of ['ㄱ', '가', '간']) {
      preedit(text);
      expect(view.textContent).toBe(text);
      expect(view.hidden).toBe(false);
      expect(received).toEqual([]);
    }
    expect(view.style.boxShadow).toBe('inset 0 -1px currentColor');
    expect(view.style.backgroundColor).not.toBe('');
    expect(key('Shift', 'ShiftLeft', 16)).toBe(true);
    expect(key('Enter', 'Enter', 229, true)).toBe(true); // Candidate selection, not terminal submit.
    expect(received).toEqual([]);
    composition('end', '간');
    edit('insertText', '간');
    composition('start');
    preedit('간');
    edit('insertFromComposition', '간', '간');
    composition('end', '간');
    await tick();
    expect(view.hidden).toBe(true);
    expect(received).toEqual(['간', '간']);
  });

  test('companion insertText does not eat the next identical independent edit', async () => {
    composition('start');
    preedit('가');
    composition('end', '가');
    edit('insertText', '가'); // Companion.
    edit('insertText', '가'); // Independent soft keyboard edit.
    composition('start');
    preedit('나');
    edit('insertText', '나');
    composition('end', '나');
    await tick();
    expect(received).toEqual(['가', '가', '나']);
  });

  test('the overlay follows cursor motion, font changes, resize, and scrolling', async () => {
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    composition('start');
    preedit('간');
    const initialPosition = [view.style.left, view.style.top];
    term.write('\x1b[2;3H');
    await frame();
    expect(view.style.left).not.toBe(initialPosition[0]!);
    expect(view.style.top).not.toBe(initialPosition[1]!);
    term.options.fontSize = 21;
    term.options.fontFamily = 'serif';
    await frame();
    expect(view.style.fontSize).toBe('21px');
    expect(view.style.fontFamily).toBe('serif');
    const initialWidthLimit = view.style.maxWidth;
    term.resize(22, 10);
    await frame();
    expect(view.style.maxWidth).not.toBe(initialWidthLimit);
    term.write('\x1b[10;1H' + '\r\n'.repeat(12));
    await frame();
    term.scrollLines(-1);
    await frame();
    expect(view.hidden).toBe(true);
    term.scrollToBottom();
    await frame();
    expect(view.hidden).toBe(false);
    expect(received).toEqual([]);
  });

  test('Gboard replaces active jamo on Backspace, commits on the next syllable, space and Enter', async () => {
    composition('start');
    preedit('간');
    expect(key('Backspace', 'Backspace', 229)).toBe(true);
    edit('deleteContentBackward', null, '가', true);
    expect(view.textContent).toBe('가');
    expect(received).toEqual([]);
    composition('end', '가');
    // A fast second composition starts while the first commit is pending. The
    // scratch textarea now holds a committed prefix plus the next preedit.
    composition('start');
    composition('update', 'ㄴ');
    edit('insertCompositionText', 'ㄴ', '가ㄴ', true);
    expect(view.textContent).toBe('ㄴ');
    expect(received).toEqual(['가']);
    composition('end', '나');
    edit('insertText', ' ');
    edit('deleteContentBackward', null);
    expect(editor.value).toBe('');
    composition('start');
    preedit('다');
    edit('insertLineBreak', null);
    composition('end', '다'); // Companion lifecycle event after the soft Enter.
    await tick();
    expect(received).toEqual(['가', '나', ' ', '\x7f', '다', '\r']);
  });

  test('Gboard keeps the DOM correction when a final consonant moves before the next syllable', async () => {
    composition('start');
    preedit('값');
    composition('end', '값');
    edit('insertFromComposition', '값', '갑');
    composition('start');
    composition('update', '사');
    edit('insertCompositionText', '사', '갑사', true);
    expect(view.textContent).toBe('사');
    composition('end', '사');
    await tick();
    expect(received).toEqual(['갑', '사']);
  });

  test('Samsung replacement edits stay local until a commit or real terminal key', async () => {
    composition('start');
    edit('insertCompositionText', 'ㄱ', 'ㄱ');
    edit('insertReplacementText', '가', '가');
    edit('insertReplacementText', '간', '간');
    expect(view.textContent).toBe('간');
    expect(received).toEqual([]);
    key('ArrowLeft', 'ArrowLeft', 37);
    composition('end', '간');
    edit('insertText', '간'); // Trailing duplicate, not a fresh syllable.
    expect(received).toEqual(['간', '\x1b[D']);
  });

  test('key bar, programmatic paste and native paste each follow the pending syllable', async () => {
    composition('start');
    preedit('한');
    term.input('\t', true);
    composition('end', '한');
    composition('start');
    preedit('글');
    term.paste('PASTE');
    composition('end', '글');
    composition('start');
    preedit('간');
    edit('insertFromPaste', 'CLIPBOARD');
    composition('end', '간');
    await tick();
    expect(received).toEqual(['한', '\t', '글', 'PASTE', '간', 'CLIPBOARD']);
  });

  test('the overlay shifts left on the last column instead of clipping wide text', async () => {
    term.write('\x1b[1;40H');
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    composition('start');
    preedit('간');
    const cellWidth = Number.parseFloat(view.style.minWidth);
    // Happy DOM does not calculate the rendered width of the wide glyph.
    Object.defineProperty(view, 'scrollWidth', { value: 2 * cellWidth });
    preedit('한');
    expect(view.style.left).toBe(`${38 * cellWidth}px`);
    expect(view.style.maxWidth).toBe(`${40 * cellWidth}px`);
    expect(received).toEqual([]);
  });

  test('composition in the contenteditable parent removes its stray text nodes', async () => {
    host.focus();
    expect(document.activeElement).toBe(host);
    composition('start', '', host);
    composition('update', '간', host);
    host.appendChild(document.createTextNode('간'));
    composition('end', '간', host);
    expect(Array.from(host.childNodes).some((node) => node.nodeType === Node.TEXT_NODE)).toBe(
      false
    );
    await tick();
    expect(received).toEqual(['간']);
  });

  test('native compositionend before ordinary blur commits to the same terminal', async () => {
    composition('start');
    preedit('한');
    composition('end', '한');
    term.blur();
    await tick();
    expect(received).toEqual(['한']);
    expect(term.isComposing).toBe(false);
  });

  test('recovers after an empty or interrupted composition without compositionend', async () => {
    composition('start');
    preedit('ㄱ');
    edit('deleteContentBackward', null, '', true);
    expect(view.hidden).toBe(true);
    expect(key('Backspace', 'Backspace')).toBe(false);
    expect(term.isComposing).toBe(false);
    composition('start');
    preedit('간');
    term.commitComposition();
    edit('insertText', ' ');
    editor.value = '다';
    editor.dispatchEvent(
      new InputEvent('input', {
        inputType: 'insertCompositionText',
        data: '다',
        isComposing: true,
        bubbles: true,
      })
    );
    expect(view.textContent).toBe('다');
    composition('end', '다');
    await tick();
    expect(received).toEqual(['\x7f', '간', ' ', '다']);
  });

  test('blur discards provisional text; disposal cancels a queued native commit', async () => {
    composition('start');
    preedit('간');
    term.blur();
    composition('end', '간');
    expect(view.hidden).toBe(true);
    expect(editor.value).toBe('');
    term.focus();
    composition('start');
    preedit('다');
    composition('end', '다');
    term.dispose();
    await tick();
    expect(received).toEqual([]);
  });

  // Adapted from MIT-licensed Ovis terminal-safari-ime-regression.ts. No
  // composition lifecycle: Safari edits first and sends keydown 229 afterward.
  test.failing(
    'deferred: Safari insertText + insertReplacementText without composition events',
    () => {
      for (const [type, text] of [
        ['insertText', 'ㅎ'],
        ['insertReplacementText', '하'],
        ['insertReplacementText', '한'],
      ]) {
        edit(type, text, text);
        key('Process', '', 229);
      }
      expect([view.textContent, received]).toEqual(['한', []]);
    }
  );

  // Adapted from MIT-licensed Ovis terminal-ipad-ime-regression.ts. A hardware
  // keyboard sends a printable jamo, then deleteContentBackward + insertText.
  test.failing('deferred: iPad keyboard jamo with ordinary deletion and insertion', () => {
    for (const [jamo, text] of [
      ['ㅎ', 'ㅎ'],
      ['ㅏ', '하'],
      ['ㄴ', '한'],
    ]) {
      if (key(jamo, '', jamo.charCodeAt(0))) {
        if (jamo !== text) edit('deleteContentBackward', null, '');
        edit('insertText', text, text);
      }
    }
    expect([view.textContent, received]).toEqual(['한', []]);
  });
});

test('canvas touch cancels the default without native focus; mousedown still focuses', async () => {
  const canvas = host.querySelector('canvas')!;
  const keybarButton = document.createElement('button');
  const canvasChild = document.createElement('span');
  host.after(keybarButton);
  canvas.appendChild(canvasChild);
  try {
    keybarButton.focus();
    for (const target of [keybarButton, canvasChild]) {
      const event = new Event('touchend', { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      await tick();
      expect(document.activeElement).toBe(keybarButton);
      expect(event.defaultPrevented).toBe(false);
    }
    const event = new Event('touchend', { bubbles: true, cancelable: true });
    canvas.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(keybarButton);

    canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(editor);
  } finally {
    keybarButton.remove();
  }
});
