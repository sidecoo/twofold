// Synchronizes ARIA validation states with CSS :user-invalid after user interaction
// per modern-web-guidance `validate-input-after-interaction`.

export function installFormValidationA11y(root: Document | HTMLElement = document): () => void {
  const doc = root instanceof Document ? root : root.ownerDocument;
  const announcer = doc.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.className = 'visually-hidden';
  doc.body.append(announcer);

  const supportsUserInvalid =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('selector(:user-invalid)');
  const dirtyMap = new WeakMap<Element, { interacted: boolean; blurred: boolean }>();
  const flagged = new WeakSet<Element>();
  const announced = new WeakSet<Element>();
  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  let announcedField: Element | undefined;

  const linkError = (el: HTMLElement, shown: boolean) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announceError = (el: HTMLElement) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const errNode = doc.getElementById(errorId);
    if (!errNode) return;
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = (errNode.textContent || '').replace(/\s+/g, ' ').trim();
    }, 400);
  };

  const syncAria = (target: EventTarget | null, announce = false) => {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) {
      return;
    }
    let invalid = false;
    if (supportsUserInvalid) {
      invalid = target.matches(':user-invalid');
    } else {
      const st = dirtyMap.get(target);
      invalid = Boolean(st?.interacted && st?.blurred && !target.validity.valid);
      target.classList.toggle('user-invalid-fallback', invalid);
      target.classList.toggle('user-valid-fallback', Boolean(st?.interacted && st?.blurred && target.validity.valid));
    }

    if (invalid) {
      if (announce && !announced.has(target)) {
        announceError(target);
        announced.add(target);
      }
      target.setAttribute('aria-invalid', 'true');
      linkError(target, true);
      flagged.add(target);
    } else if (flagged.has(target) || target.getAttribute('aria-invalid') !== 'true') {
      target.setAttribute('aria-invalid', 'false');
      linkError(target, false);
      flagged.delete(target);
      announced.delete(target);
      if (announcedField === target) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  const onBlur = (e: Event) => {
    const el = e.target as Element | null;
    if (el) {
      const st = dirtyMap.get(el) ?? { interacted: false, blurred: false };
      st.blurred = true;
      dirtyMap.set(el, st);
    }
    syncAria(e.target, true);
  };

  const onInput = (e: Event) => {
    const el = e.target as Element | null;
    if (el) {
      const st = dirtyMap.get(el) ?? { interacted: false, blurred: false };
      st.interacted = true;
      dirtyMap.set(el, st);
    }
    syncAria(e.target, false);
  };

  const onChange = (e: Event) => {
    const el = e.target as Element | null;
    if (el) {
      dirtyMap.set(el, { interacted: true, blurred: true });
    }
    syncAria(e.target, true);
  };

  const onInvalid = (e: Event) => {
    const el = e.target as Element | null;
    if (el) {
      dirtyMap.set(el, { interacted: true, blurred: true });
      announced.add(el);
    }
    syncAria(e.target, false);
  };

  root.addEventListener('blur', onBlur, true);
  root.addEventListener('input', onInput, true);
  root.addEventListener('change', onChange, true);
  root.addEventListener('invalid', onInvalid, true);

  return () => {
    clearTimeout(announceTimer);
    root.removeEventListener('blur', onBlur, true);
    root.removeEventListener('input', onInput, true);
    root.removeEventListener('change', onChange, true);
    root.removeEventListener('invalid', onInvalid, true);
    announcer.remove();
  };
}
