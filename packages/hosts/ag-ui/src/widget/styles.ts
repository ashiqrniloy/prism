/** In a cascade layer, so any rule of the page's own stylesheet wins over it. */
export const STYLES = `@layer prism-chat {
.prism-chat-root {
  --prism-chat-background: light-dark(#fff, #1b1c1f);
  --prism-chat-text: light-dark(#1d1e20, #ececee);
  --prism-chat-muted: light-dark(#5d6066, #a5a8ae);
  --prism-chat-border: light-dark(#d9dadd, #3a3c41);
  --prism-chat-surface: light-dark(#f3f3f5, #26282c);
  --prism-chat-accent: light-dark(#1f5fbf, #8ab4f8);
  color-scheme: light dark;
  box-sizing: border-box; display: flex; flex-direction: column; gap: .5rem; height: 100%; min-height: 20rem; padding: .75rem;
  background: var(--prism-chat-background); color: var(--prism-chat-text); font: 1rem/1.5 system-ui, sans-serif;
}
.prism-chat-root[data-theme="light"] { color-scheme: light; }
.prism-chat-root[data-theme="dark"] { color-scheme: dark; }
.prism-chat-root [hidden] { display: none; }
.prism-chat-title { font-weight: 600; }
.prism-chat-messages { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: .75rem; }
.prism-chat-message { max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
.prism-chat-message[data-role="user"] { align-self: flex-end; max-width: 85%; padding: .5rem .75rem; border-radius: .75rem; background: var(--prism-chat-surface); }
.prism-chat-message a { color: var(--prism-chat-accent); }
.prism-chat-message blockquote { margin: .25rem 0; padding-inline-start: .75rem; border-inline-start: 3px solid var(--prism-chat-border); }
.prism-chat-code, .prism-chat-arguments { margin: .25rem 0; padding: .5rem .75rem; overflow: auto; border-radius: .5rem; background: var(--prism-chat-surface); font: .875rem/1.45 ui-monospace, monospace; }
.prism-chat-code { white-space: pre; }
.prism-chat-arguments { max-height: 20rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.prism-chat-approval { padding: .75rem; border: 1px solid var(--prism-chat-border); border-radius: .5rem; }
.prism-chat-approval + .prism-chat-approval { margin-top: .5rem; }
.prism-chat-approval p { margin: 0 0 .5rem; overflow-wrap: anywhere; }
.prism-chat-approval-title { font-weight: 600; }
.prism-chat-note, .prism-chat-status { margin: 0; color: var(--prism-chat-muted); font-size: .875rem; }
.prism-chat-status { min-height: 1.5em; }
.prism-chat-controls, .prism-chat-composer { display: flex; gap: .5rem; align-items: flex-end; }
.prism-chat-input { flex: 1; resize: vertical; padding: .5rem; border: 1px solid var(--prism-chat-border); border-radius: .5rem; background: var(--prism-chat-background); color: inherit; font: inherit; }
.prism-chat-root button { padding: .4rem .9rem; border: 1px solid var(--prism-chat-border); border-radius: .5rem; background: var(--prism-chat-surface); color: inherit; font: inherit; cursor: pointer; }
.prism-chat-root button:disabled { opacity: .5; cursor: default; }
}`;
