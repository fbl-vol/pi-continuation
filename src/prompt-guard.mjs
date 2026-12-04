const methods = ['select', 'confirm', 'input', 'editor', 'custom'];
export const hostPromptCause = kind => ({ source: 'host-lifecycle', kind: methods.includes(kind) ? kind : undefined });

/**
 * Pi coalesces UI lifecycle events and emits them asynchronously. Intercept calls
 * on its shared extension UI object before display; lifecycle events remain a
 * fallback for other host contexts. This is not a prose classifier or authority.
 */
export function guardPromptUI(ui, onExternalPrompt, scope) {
  // A scope's base layer outlives this guard, including cached shared UI.
  scope?.observeUI(ui);
  const originals = new Map();
  const wrappers = new Map();
  let external = 0;
  let own = 0;
  let revision = 0;
  let lifecycleExternal = false;
  let disposed = false;
  let invalidated = false;
  let stopScope;
  const signal = cause => { revision++; onExternalPrompt(cause); };
  const intact = () => {
    if (disposed || invalidated) return false;
    if (methods.every(name => ui[name] === wrappers.get(name))) return true;
    // Once observation was lost, restoring the functions cannot restore consent
    // or make the caller's old stop eligible again, including after reload.
    invalidated = true;
    signal({ source: 'integrity' });
    return false;
  };
  const busy = () => external > 0 || own > 0 || lifecycleExternal || scope?.active === true;
  const restore = () => {
    disposed = true;
    stopScope?.();
    for (const [name, wrapped] of wrappers) {
      if (ui[name] === wrapped) ui[name] = originals.get(name);
    }
  };

  const owned = async (name, args) => {
    if (!intact() || busy()) return;
    const before = revision;
    own++;
    let result;
    try {
      result = await (name === 'confirm' && scope ? scope.confirmOwned(ui, ...args) :
        originals.get(name).apply(ui, args));
    } finally { own--; }
    if (intact() && !busy() && revision === before) return result;
  };

  try {
    for (const name of methods) {
      if (typeof ui[name] !== 'function') throw new Error('Unsupported prompt UI surface');
      const original = ui[name];
      originals.set(name, original);
      const wrapped = (...args) => {
        if (disposed) return original.apply(ui, args);
        external++;
        // The host layer broadcasts once to every guard, before native display.
        if (!scope) signal({ source: 'shared-ui', kind: name });
        try { return Promise.resolve(original.apply(ui, args)).finally(() => { external--; }); }
        catch (error) { external--; throw error; }
      };
      wrappers.set(name, wrapped);
      ui[name] = wrapped;
      if (ui[name] !== wrapped) throw new Error('Prompt UI is not writable');
    }
    stopScope = scope?.subscribe(signal);
  } catch (error) { restore(); throw error; }

  return {
    get intact() { return intact(); },
    get blocked() { return !intact() || busy(); },
    get confirming() { return intact() && own > 0 && external === 0 && !lifecycleExternal && !scope?.active; },
    get revision() { return revision; },
    start(kind) {
      // Our native confirmation is not an approval hold. A wrapped concurrent
      // call already signalled synchronously, even if Pi hides its nested span.
      if (own > 0 && external === 0) return;
      lifecycleExternal = true;
      signal(hostPromptCause(kind));
    },
    end() { lifecycleExternal = false; },
    async confirm(...args) { return await owned('confirm', args) === true; },
    select(...args) { return owned('select', args); },
    input(...args) { return owned('input', args); },
    dispose: restore,
  };
}
