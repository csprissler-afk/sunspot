// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntakePreviewApp } from '../../src/intake';

describe('Independent Verification — Phase 1b UI Harness (IntakePreviewApp)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('mounts IntakePreviewApp locally for on-device 20-photo drop-in with zero network requests and no jargon', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(IntakePreviewApp));
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Add photos of your spot');
    expect(text).toContain('never uploaded');
    expect(text).not.toMatch(/\b(EXIF|MIME|IFD|TIFF)\b/);

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    expect(fileInput?.multiple).toBe(true);
    expect(fileInput?.accept).toContain('.heic');

    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
