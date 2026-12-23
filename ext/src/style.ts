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
header{display:flex;align-items:center;gap:8px;margin:-12px -12px 8px;padding:8px 12px;position:sticky;top:-12px;z-index:2;background:var(--bg);cursor:grab;user-select:none;touch-action:none;border-bottom:1px solid var(--line)}
header.dragging{cursor:grabbing}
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
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--line);margin-top:6px;overflow-x:auto;scrollbar-width:none}
.tabs button{background:transparent;color:var(--mut);border-radius:6px 6px 0 0;font-weight:500;padding:5px 10px;white-space:nowrap;display:inline-flex;align-items:center;gap:5px;flex:none}
.tabs button.on{color:var(--fg);box-shadow:inset 0 -2px 0 var(--acc)}
.out{margin:6px 0 0;max-height:240px;overflow:auto;background:var(--code);border-radius:6px;padding:8px;font:11.5px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-word}
.log .le{padding:3px 0;border-bottom:1px solid var(--line)}.log .le.bad{color:var(--bad)}.log .le.grant,.log .le.revoke{color:var(--warn)}
.settings{border:1px solid var(--line);border-radius:7px;padding:8px;margin-bottom:8px}
.settings label{display:block}
.fab .devtag{position:absolute;left:-6px;bottom:-4px;font:700 9px/1 system-ui,sans-serif;padding:2px 4px;border-radius:4px;background:#7c3aed;color:#fff;letter-spacing:.02em}
.fab.dev{border-color:#7c3aed}
.pill.dev{background:#7c3aed;border-color:#7c3aed;color:#fff;font-weight:700}
.fab .unread{display:none;position:absolute;top:2px;left:2px;width:10px;height:10px;border-radius:50%;background:var(--acc);border:2px solid var(--bg)}
.fab.has-unread{opacity:1}.fab.has-unread .unread{display:block}
.chs{display:flex;gap:4px;margin:2px 0 4px}
.chs button{flex:1;background:transparent;color:var(--mut);border:1px solid var(--line);font-weight:500;padding:5px 6px;display:flex;gap:6px;justify-content:center;align-items:center;position:relative}
.chs button.on{color:var(--fg);border-color:var(--acc);box-shadow:inset 0 -2px 0 var(--acc)}
.chs .n{font-size:11px;min-width:18px;padding:0 5px;border-radius:99px;background:var(--code);color:var(--mut)}
.chs .udot{position:absolute;top:3px;right:4px;width:7px;height:7px;border-radius:50%;background:var(--acc)}
.chkey{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:4px}
.hist{max-height:260px;min-height:60px;overflow:auto;border:1px solid var(--line);border-radius:7px;padding:4px 8px;margin:6px 0}
.m{padding:6px 0;border-bottom:1px solid var(--line)}.m:last-child{border-bottom:0}
.m.agent{padding-left:8px;border-left:3px solid var(--acc)}
.mh{font-size:12px}.mh .to{color:var(--mut)}.mh .ev{color:var(--warn)}
.mt{white-space:pre-wrap;word-break:break-word;margin-top:2px}
.m details{margin-top:4px}.m summary{cursor:pointer}
.m pre.ctxmd{max-height:160px;overflow:auto;background:var(--code);padding:6px;border-radius:5px}
.composer{position:relative;margin:4px 0}
.composer textarea{margin:0;padding-top:30px}
.avatars{position:absolute;top:5px;left:8px;right:8px;display:flex;align-items:center;pointer-events:auto}
.av{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;color:#fff;font:700 10px/1 ui-monospace,Menlo,monospace;border:2px solid var(--bg);margin-left:-5px;cursor:default;text-transform:lowercase}
.av:first-child{margin-left:0}
.av.off{opacity:.4}.av.dead{filter:grayscale(1)}
.av.more{background:var(--code)!important;color:var(--mut)}
.avn{margin-left:8px}
.tabs .x{font-size:10px;opacity:.55;padding:1px 3px;border-radius:4px;margin-left:1px}
.tabs .x:hover{opacity:1;background:var(--code);color:var(--bad)}
.tabs button.dead span:first-of-type{text-decoration:line-through;opacity:.6}
.tabs .plus{font-weight:700;color:var(--acc);padding:5px 9px}
.adot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
.out.term{max-height:300px;min-height:120px;white-space:pre;word-break:normal;overflow:auto;margin-bottom:4px}
.termin{display:flex;gap:6px}
.termin input{flex:1;font:12px ui-monospace,Menlo,monospace}
.panel.dropping{outline:3px dashed var(--acc);outline-offset:-3px}
.fab.dropping{transform:scale(1.2);box-shadow:0 0 0 4px var(--acc)}
.addmenu{border:1px solid var(--line);border-radius:8px;padding:6px;margin:6px 0;background:var(--bg);box-shadow:0 6px 18px rgba(0,0,0,.15)}
.addmenu input{margin-bottom:4px}
.addlist{max-height:240px;overflow:auto}
.cand{display:block;width:100%;text-align:left;background:transparent;color:var(--fg);font-weight:400;padding:5px 6px;border-radius:6px}
.cand:hover{background:var(--code)}
.cand b{font-weight:600;margin-left:4px}
.cand .ct{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:1px 0 0 16px}
.sug{font-size:10px;margin-left:6px;padding:0 6px;border-radius:99px;background:var(--acc);color:var(--acc-fg)}
.drop{--bg:#fff;--fg:#1c1c1a;--mut:#6b6b66;--acc:#2f6f4f;position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(47,111,79,.12);border:3px dashed var(--acc);pointer-events:none;font-size:15px;color:var(--fg)}
@media (prefers-color-scheme:dark){.drop{--bg:#1f1f1d;--fg:#ecebe6;--mut:#9a9993;--acc:#5fb48a}}
.dropcard{background:var(--bg);border:1px solid var(--acc);border-radius:14px;padding:18px 26px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.25);max-width:min(420px,calc(100vw - 32px))}
.dropic{font-size:28px;color:var(--acc);line-height:1}
.dropcard .sm{margin-top:4px;word-break:break-all}
.sites{margin:8px 0;display:grid;gap:4px}
.sites .site{justify-content:space-between;align-items:center}
.sites code{font-size:11px;word-break:break-all}
`;
