export const css = `
:host{all:initial}
*{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.fab,.panel{--bg:#fff;--fg:#1c1c1a;--mut:#6b6b66;--line:#e3e2dc;--acc:#2f6f4f;--acc-fg:#fff;--bad:#b33;--code:#f3f2ee;--warn:#9a5b00}
@media (prefers-color-scheme:dark){.fab,.panel{--bg:#1f1f1d;--fg:#ecebe6;--mut:#9a9993;--line:#3a3935;--acc:#5fb48a;--acc-fg:#0d1a13;--bad:#e07070;--code:#2a2a27;--warn:#e0a54a}}
.fab{position:fixed;right:16px;bottom:16px;width:40px;height:40px;border-radius:50%;border:1px solid var(--line);background:var(--bg);color:var(--acc);font:700 14px/1 ui-monospace,Menlo,monospace;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.18);opacity:.75;transition:opacity .15s,transform .15s}
.fab:hover{opacity:1}
.fab .dot{display:none;position:absolute;top:2px;right:2px;width:10px;height:10px;border-radius:50%;background:var(--warn);border:2px solid var(--bg)}
.fab.live{opacity:1}.fab.live .dot{display:block}
.fab.flash{transform:scale(1.15);box-shadow:0 0 0 4px var(--warn)}
.panel{position:fixed;right:16px;bottom:66px;width:400px;max-width:calc(100vw - 32px);max-height:min(78vh,720px);overflow:auto;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.22);padding:12px;font-size:13px;line-height:1.45}
.panel[hidden],[hidden]{display:none!important}
header{display:flex;align-items:center;gap:8px;margin-bottom:8px}
.grow{flex:1}
.row{display:flex;gap:6px;align-items:center;margin:6px 0;flex-wrap:wrap}
select,input:not([type]),textarea{width:100%;font-size:13px;padding:6px 8px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--fg)}
select{flex:1;width:auto;min-width:0}
textarea{resize:vertical;margin:4px 0;font-family:inherit}
button{font-size:13px;border:0;border-radius:7px;padding:6px 12px;background:var(--acc);color:var(--acc-fg);cursor:pointer;font-weight:600}
button:disabled{opacity:.5;cursor:default}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line);font-weight:500}
button.icon{background:transparent;color:var(--mut);padding:2px 6px;font-weight:400}
button.sm,.sm{font-size:12px}button.sm{padding:3px 8px}
a{color:var(--acc)}
.pill{font-size:11px;padding:1px 8px;border-radius:99px;border:1px solid var(--line);color:var(--mut)}
.pill.ok{color:var(--acc);border-color:var(--acc)}.pill.bad{color:var(--bad);border-color:var(--bad)}
.mut{color:var(--mut)}p{margin:6px 0}
.chk{display:flex;gap:6px;align-items:center;cursor:pointer}
.grant{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--warn);border-radius:7px;color:var(--warn);margin:6px 0}
.grant b{color:var(--fg);font-weight:600}
.ctx{position:relative;border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:6px;padding:6px 26px 6px 8px;margin:6px 0;background:var(--code)}
.ctx .icon{position:absolute;top:2px;right:2px}
.ctxmd{white-space:pre-wrap;word-break:break-word;font:12px/1.4 ui-monospace,Menlo,monospace;max-height:90px;overflow:hidden}
.status{min-height:1em;margin:4px 0;color:var(--mut)}.status.ok{color:var(--acc)}.status.err{color:var(--bad)}
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--line);margin-top:8px}
.tabs button{background:transparent;color:var(--mut);border-radius:6px 6px 0 0;font-weight:500;padding:5px 10px}
.tabs button.on{color:var(--fg);box-shadow:inset 0 -2px 0 var(--acc)}
.out{margin:6px 0 0;max-height:240px;overflow:auto;background:var(--code);border-radius:6px;padding:8px;font:11.5px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-word}
.log .le{padding:3px 0;border-bottom:1px solid var(--line)}.log .le.bad{color:var(--bad)}.log .le.grant,.log .le.revoke{color:var(--warn)}
.settings{border:1px solid var(--line);border-radius:7px;padding:8px;margin-bottom:8px}
.settings label{display:block}
`;
