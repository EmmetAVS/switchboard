// The dashboard's CSS, served inline under the page's CSP nonce. The look follows hq (agent-infra/hq/static): tokens first,
// then base, components, pages. No inline style attributes anywhere: everything is a class.
// Fonts: the CSP has no font-src, so web fonts can't load; the stacks use system UI and JetBrains Mono for machines that
// have them installed and fall back to the system faces.
export const CSS = `
:root{
  --bg:#f6f7fb;--panel:#fff;--panel2:#f4f5fa;--ink:#1a1a2d;--muted:#62677d;--line:#dde0eb;--rail-bg:#fff;--nav-ink:#51566b;
  --accent:#5944cc;--accent-soft:#efecff;--accent-ink:#fff;
  --ok:#17803d;--ok-bg:rgba(23,128,61,.1);--warn:#9a5700;--warn-bg:rgba(154,87,0,.11);--bad:#c0322b;--bad-bg:rgba(192,50,43,.1);--bad-ink:#fff;--info:#1c62b5;--info-bg:rgba(28,98,181,.1);
  --glow:0 0 0 transparent;--grid:rgba(15,30,41,.06);--stage:radial-gradient(circle at 50% 45%,#fff,#e6edf2 80%);--shadow:0 10px 30px rgba(15,30,41,.16);
  --c0:#2a78d6;--c1:#eb6834;--c2:#1baf7a;--c3:#eda100;--c4:#e87ba4;--c5:#008300;--c6:#6250d6;--cx:#8796a3;
  --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--r:12px;
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  --mono:"JetBrains Mono","JB Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#101116;--panel:#191b23;--panel2:#21232e;--ink:#f2f2f8;--muted:#a4a8bb;--line:#30333f;--rail-bg:#15161d;--nav-ink:#c4c7d6;
  --accent:#b1a4ff;--accent-soft:#302a4d;--accent-ink:#18132c;
  --ok:#5be38a;--ok-bg:rgba(91,227,138,.12);--warn:#ffb454;--warn-bg:rgba(255,180,84,.12);--bad:#ff6b6b;--bad-bg:rgba(255,107,107,.13);--bad-ink:#240606;--info:#6cb6ff;--info-bg:rgba(108,182,255,.12);
  --glow:0 0 0 transparent;--grid:rgba(120,170,200,.09);--stage:radial-gradient(circle at 50% 45%,#0f1c26,#070c11 78%);--shadow:0 12px 36px rgba(0,0,0,.5);
  --c0:#3987e5;--c1:#d95926;--c2:#199e70;--c3:#c98500;--c4:#d55181;--c5:#0ca30c;--c6:#9085e9;--cx:#6b7f8e;
  color-scheme:dark;
}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
html,body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
body{overflow-x:hidden}
[hidden]{display:none!important}
a{color:var(--accent);text-underline-offset:2px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.muted{color:var(--muted)}.small{font-size:13.5px}.mono{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.w100{width:100%}.mt6{margin-top:6px}.mt8{margin-top:8px}.mt12{margin-top:12px}.pad{padding:var(--s5) 0}
.prewrap{white-space:pre-wrap}

/* Persistent navigation on wide screens, disclosure menu on small ones. */
.app{min-height:100vh;--rail:224px}
header.top{position:fixed;inset:0 auto 0 0;width:var(--rail);background:var(--rail-bg);border-right:1px solid var(--line);z-index:10;display:flex;flex-direction:column;padding:30px 16px}
.brand{display:flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;font-weight:680;font-size:19px;letter-spacing:-.045em;margin:0 9px 35px}
.mark{width:18px;height:18px;border-radius:6px;background:var(--accent)}
#menu{display:none}
#pages{overflow:auto;position:relative}
.nav-group+.nav-group{margin-top:28px}
.nav-group>span{display:block;margin:0 12px 9px;font-size:11px;text-transform:uppercase;letter-spacing:.1em;font-weight:650;color:var(--muted)}
nav a{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:8px;color:var(--nav-ink);text-decoration:none;font-size:14px;font-weight:500;margin-bottom:3px}
nav .glyph{width:18px;height:18px}
nav a:hover{background:var(--panel2);color:var(--ink)}
nav a.on{background:var(--accent-soft);color:var(--accent);font-weight:620}
nav a:focus-visible{outline-offset:-2px}
nav a .n{margin-left:auto;background:var(--warn-bg);color:var(--warn);border-radius:6px;padding:0 6px;font-size:12px}
#view{margin-left:var(--rail);padding:40px max(32px,calc((100% - var(--rail) - 1080px)/2)) 64px}
.page-head{margin-bottom:26px}
.page-head h1{font-size:32px;line-height:1.2;font-weight:680;letter-spacing:-.04em;margin:0}
.page-head p{margin:6px 0 0;color:var(--muted);font-size:15px}
@media(max-width:1100px){.app{--rail:206px}#view{padding:28px 22px 48px}header.top{padding-inline:11px}}
@media(max-width:900px){
  .app{--rail:0px}
  header.top{position:sticky;width:auto;flex-direction:row;align-items:center;justify-content:space-between;padding:10px 16px;border:0;border-bottom:1px solid var(--line)}
  .top .brand{margin:0;font-size:18px}
  #menu{display:flex;width:40px;height:40px;padding:0}
  #pages{position:absolute;inset:100% 0 auto;background:var(--rail-bg);border-bottom:1px solid var(--line);padding:16px;max-height:calc(100dvh - 64px);box-shadow:var(--shadow)}
  #menu[aria-expanded=false]+nav{display:none}
  .nav-group+.nav-group{margin-top:16px}
  #view{padding:24px 16px 48px}
  .page-head{margin-bottom:20px}.page-head h1{font-size:27px}
}
#view>*{animation:fade .18s ease both}
@keyframes fade{from{opacity:0}to{opacity:1}}

/* ---- cards: a title bar, then content ---- */
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:var(--s4);margin:0 0 var(--s4);overflow:hidden}
.card>h2:first-child{display:flex;align-items:center;gap:var(--s2);margin:calc(-1*var(--s4)) calc(-1*var(--s4)) var(--s3);padding:10px var(--s4);border-bottom:1px solid var(--line);background:var(--panel2);font:600 13px var(--mono);letter-spacing:.02em}
.card>h2:first-child::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 8px color-mix(in srgb,var(--ok) 60%,transparent)}
.card h2{font-size:16px;margin:0 0 10px}
.card h3{margin:var(--s4) 0 var(--s2);font:600 13px var(--mono);letter-spacing:.02em}
.card p{margin:var(--s2) 0}
.card .card{background:var(--panel2);margin:var(--s3) 0 0}
.card .card.focus{border-color:var(--ok);box-shadow:0 0 0 1px var(--ok)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 var(--s4)}

/* ---- sections (pass 3): heading, one-line description, content in a well, actions underneath; spacing scale 4/8/12/16/24/32 ---- */
.card.s2x{background:none;border:0;border-radius:0;padding:0;margin:var(--s6) 0 0;overflow:visible}
.card.s2x:first-child{margin-top:0}
.card.s2x>h2:first-child{display:block;margin:0 0 var(--s1);padding:0;border:0;background:none;font:600 18px/1.3 var(--sans);letter-spacing:0}
.card.s2x>h2:first-child::before{display:none}
.s2x>.desc{margin:0 0 var(--s4);color:var(--muted);font-size:14px;max-width:62ch}
.s2x>h2:first-child+.well{margin-top:var(--s3)}
.well{padding:var(--s4);background:var(--panel);border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.well>*:first-child{margin-top:0}.well>*:last-child{margin-bottom:0}
.well .tablewrap{margin:0 calc(-1*var(--s4))}
.well>.row:not(:first-child),.well>.sel+.row,.well>textarea+.row{margin-top:var(--s4)}
.acts2{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin-top:var(--s4)}
.well .well{background:var(--panel2)}

/* ---- tables: one style everywhere; on phones each row becomes a stacked block ---- */
.tablewrap{overflow-x:auto;margin:0 calc(-1*var(--s4))}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:9px var(--s2);border-top:1px solid var(--line);vertical-align:top;font-size:14px}
th:first-child,td:first-child{padding-left:var(--s4)}th:last-child,td:last-child{padding-right:var(--s4)}
th{color:var(--muted);font:500 12px var(--mono);border-top:none;padding-top:2px;white-space:nowrap}
tr:not(:first-child):hover td{background:var(--accent-soft)}
td.act{text-align:right}

/* ---- controls ---- */
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-weight:600;font-size:14px;padding:7px 14px;min-height:36px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);color:var(--ink);cursor:pointer;text-decoration:none;transition:filter .12s,background .12s,color .12s}
button:hover,.btn:hover{border-color:var(--muted)}button:active{transform:translateY(1px)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}button.primary:hover{filter:brightness(1.08)}
button.danger{background:var(--bad-bg);border-color:transparent;color:var(--bad)}button.danger:hover{border-color:var(--bad)}
button.solid-bad{background:var(--bad);border-color:var(--bad);color:var(--bad-ink)}
button.ghost{background:transparent}
button.small,.btn.small{padding:3px 10px;min-height:30px;font-size:13px}
button:disabled{opacity:.5;cursor:default;transform:none}
input,select,textarea{font:inherit;font-size:15px;color:var(--ink);background-color:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 11px;max-width:100%;min-height:38px;accent-color:var(--accent);transition:border-color .12s,box-shadow .12s}
input:hover,select:hover,textarea:hover{border-color:var(--muted)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
input::placeholder,textarea::placeholder{color:var(--muted);opacity:.8}
input:disabled,select:disabled,textarea:disabled{opacity:.5;cursor:not-allowed;background-color:var(--panel2)}
input[type=checkbox],input[type=radio]{appearance:none;-webkit-appearance:none;flex:none;display:inline-grid;place-content:center;min-height:0;width:20px;height:20px;padding:0;vertical-align:middle;margin:0 var(--s2) 0 0;border:1.5px solid var(--muted);background:var(--panel);box-shadow:none;cursor:pointer}
input[type=checkbox]{border-radius:5px}input[type=radio]{border-radius:50%}
input[type=checkbox]::after{content:"";width:10px;height:6px;border-left:2.5px solid var(--accent-ink);border-bottom:2.5px solid var(--accent-ink);transform:rotate(-45deg) translate(1px,-1px) scale(0);transition:transform .12s}
input[type=radio]::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent-ink);transform:scale(0);transition:transform .12s}
input[type=checkbox]:checked,input[type=radio]:checked{background:var(--accent);border-color:var(--accent)}
input[type=checkbox]:checked::after{transform:rotate(-45deg) translate(1px,-1px) scale(1)}input[type=radio]:checked::after{transform:scale(1)}
input[type=checkbox]:hover,input[type=radio]:hover{border-color:var(--accent)}
input[type=checkbox]:focus-visible,input[type=radio]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input[type=checkbox]:disabled,input[type=radio]:disabled{opacity:.45;cursor:not-allowed}
label.cb{display:flex;align-items:center;margin:var(--s3) 0 0;color:var(--ink);font-weight:400;cursor:pointer}
input[type=file]{padding:5px}
input[type=date]{min-width:150px}
input[type=date]::-webkit-calendar-picker-indicator{cursor:pointer;opacity:.7}input[type=date]::-webkit-calendar-picker-indicator:hover{opacity:1}
input[type=search]{-webkit-appearance:none;appearance:none}input[type=search]::-webkit-search-cancel-button{-webkit-appearance:none}
input[type=range]{-webkit-appearance:none;appearance:none;height:22px;background:none;border:0;padding:0;cursor:pointer}
input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:var(--line)}input[type=range]::-moz-range-track{height:4px;border-radius:2px;background:var(--line)}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:18px;margin-top:-7px;border-radius:50%;background:var(--accent);border:3px solid var(--panel);box-shadow:0 0 0 1px var(--accent)}
input[type=range]::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:var(--accent);border:3px solid var(--panel);box-shadow:0 0 0 1px var(--accent)}
input[type=range]:focus-visible{outline:2px solid var(--accent);outline-offset:4px}
input[type=file]::file-selector-button{font:inherit;font-weight:600;font-size:13px;margin-right:var(--s2);padding:3px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);color:var(--ink);cursor:pointer}
/* Selects: the browser's own list opens on click (it can't be styled), but the closed control is drawn here: one chevron, one height, one focus ring, in light and dark. */
select{appearance:none;-webkit-appearance:none;padding-right:34px;cursor:pointer;
  background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 17px) 52%,calc(100% - 12px) 52%;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
select:hover,select:focus{background-image:linear-gradient(45deg,transparent 50%,var(--accent) 50%),linear-gradient(135deg,var(--accent) 50%,transparent 50%)}
select:disabled{cursor:not-allowed}
option,optgroup{background:var(--panel);color:var(--ink)}
textarea{width:100%;min-height:80px;display:block;resize:vertical}
td input,td select{font-size:14px;padding:4px 8px;min-height:34px}td select{padding-right:30px}
label{display:block;margin:var(--s3) 0 var(--s1);font-size:14px;font-weight:500;color:var(--muted)}
label.inl{display:inline-flex;align-items:center;margin:0;color:var(--ink)}
.row{display:flex;gap:var(--s2);flex-wrap:wrap;align-items:center}
.row+.row{margin-top:var(--s2)}
.limits{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s3);margin-top:var(--s2)}
.lim{margin:0;font-size:12.5px;color:var(--muted)}.lim select{display:block;margin-top:2px;color:var(--ink)}
.grow{flex:1;min-width:160px}
.fgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 var(--s4);align-items:start}
.stp label.sh,.stp .sh label{display:block;margin:0;color:var(--ink);font-size:15px;font-weight:600}
.idtag{font:12px var(--mono);color:var(--muted);margin-left:4px;font-weight:400}
.rn{display:inline-flex;align-items:center;gap:var(--s1);flex-wrap:wrap}.alist{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s4)}.agl{display:flex;flex-direction:column;gap:var(--s2);min-width:0}.agr .rn{gap:var(--s1) var(--s3)}.agb{display:inline-flex;gap:var(--s1);flex-wrap:wrap}
.pencil{display:inline-grid;place-content:center;width:24px;height:24px;min-height:0;padding:0;border:0;border-radius:4px;background:transparent;color:var(--muted);font-size:14px;line-height:1}.pencil:hover{background:var(--line);color:var(--ink)}
.rnform{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);font:400 15px var(--sans);letter-spacing:0}.rnform input{width:min(260px,100%)}.rnform .err{flex:1 1 100%;color:var(--bad)}.rnform .err:empty{display:none}
.pill[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
.sw small{display:block;font-size:12.5px;font-weight:400}
label.sw.between{margin-top:var(--s4)}
.sw.between>span{min-width:0}
details summary{cursor:pointer;color:var(--muted);margin:var(--s3) 0 var(--s2)}
pre{font:12.5px/1.5 var(--mono);background:var(--panel2);border:1px solid var(--line);border-radius:4px;padding:var(--s2) var(--s3);overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:var(--s2) 0}

/* ---- chips, trust levels, banners ---- */
.chip{display:inline-block;font:500 11.5px/1.6 var(--mono);padding:0 7px;border-radius:3px;margin:0 4px 2px 0;background:var(--panel2);color:var(--muted);box-shadow:inset 0 0 0 1px var(--line);white-space:nowrap;text-decoration:none;vertical-align:1px}
.lvl-1{background:var(--warn-bg);color:var(--warn);box-shadow:none}.lvl-2{background:var(--info-bg);color:var(--info);box-shadow:none}.lvl-3{background:var(--accent-soft);color:var(--accent);box-shadow:none}
.chip.ok{background:var(--ok-bg);color:var(--ok);box-shadow:none}.chip.warn{background:var(--warn-bg);color:var(--warn);box-shadow:none}.chip.bad{background:var(--bad-bg);color:var(--bad);box-shadow:none}
.banner{border-radius:var(--r);padding:10px 14px;margin:0 0 var(--s3);border:1px solid transparent;border-left-width:3px;overflow-wrap:anywhere}
.banner.warn{background:var(--warn-bg);border-left-color:var(--warn)}.banner.bad{background:var(--bad-bg);border-left-color:var(--bad)}.banner.ok{background:var(--ok-bg);border-left-color:var(--ok)}
.banner.warn>b:first-child{color:var(--warn)}.banner.bad>b:first-child{color:var(--bad)}.banner.ok>b:first-child{color:var(--ok)}
ol.steps{margin:6px 0 0 18px;padding:0}ol.steps li{margin:3px 0}
.codes{columns:2;font-family:var(--mono)}

/* ---- thread messages ---- */
.msg{border-top:1px solid var(--line);padding:var(--s3) 0}.msg:first-of-type{border-top:0}
.msg .meta{font-size:13px;color:var(--muted)}.msg>pre{white-space:pre-wrap;font:15px/1.55 var(--sans);background:none;border:0;padding:0;margin:var(--s1) 0 0;overflow-wrap:anywhere}

/* ---- loading, empty, error ---- */
.skeleton{height:14px;border-radius:4px;margin:14px 0;background:linear-gradient(90deg,var(--line),var(--panel2),var(--line));background-size:200% 100%;animation:sk 1.3s linear infinite}
.skeleton:nth-child(2){width:72%}.skeleton:nth-child(3){width:48%}
@keyframes sk{to{background-position:-200% 0}}
.empty{display:flex;flex-direction:column;align-items:center;gap:var(--s1);padding:28px var(--s4);text-align:center;color:var(--muted)}
.empty::before{content:"";width:34px;height:34px;margin-bottom:var(--s2);border:1.5px dashed var(--line);border-radius:50%;background:radial-gradient(circle,var(--line) 0 2.5px,transparent 3px)}
.empty b{color:var(--ink);font-weight:600}
.empty.small{padding:var(--s3) 0;align-items:flex-start;text-align:left}.empty.small::before{display:none}
.errbox{display:flex;align-items:center;justify-content:space-between;gap:var(--s4);flex-wrap:wrap;padding:var(--s4);border:1px solid var(--bad);border-radius:var(--r);background:var(--bad-bg);margin:0 0 var(--s4)}
.errbox b{display:block;color:var(--bad)}.errbox span{color:var(--muted);font-size:14px}

/* ---- sign-in, claim, consent ---- */
.hero{max-width:420px;margin:12vh auto 0;padding:var(--s5)}
.hero .brand{margin:0 0 var(--s4);font-size:15px}.hero .brand .bt{display:inline}
.hero h2{font-size:20px}
.hero .chip{white-space:normal}
.hero>.row>button.primary{flex:1;min-height:42px}
@media (max-width:460px){.hero{margin:6vh var(--s4) 0}}

/* ---- toasts and dialogs ---- */
#toasts{position:fixed;z-index:60;left:50%;bottom:max(var(--s4),env(safe-area-inset-bottom,0px));transform:translateX(-50%);display:flex;flex-direction:column;gap:var(--s2);width:min(440px,calc(100vw - 24px));pointer-events:none}
.toast{pointer-events:auto;display:flex;align-items:flex-start;gap:var(--s3);padding:10px var(--s3) 10px var(--s4);background:var(--panel);color:var(--ink);border:1px solid var(--line);border-left:3px solid var(--ok);border-radius:var(--r);box-shadow:var(--shadow);animation:toastin .18s ease both}
.toast.bad{border-left-color:var(--bad)}
.toast .tmsg{flex:1;min-width:0;overflow-wrap:anywhere;padding-top:2px}
.toast .tx{padding:0 var(--s2);min-height:28px;background:transparent;border:0;color:var(--muted);font-size:18px;line-height:1}
.toast.out{opacity:0;transform:translateY(6px);transition:opacity .16s,transform .16s}
@keyframes toastin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
dialog.modal{width:min(440px,calc(100vw - 24px));max-width:none;padding:0;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
dialog.modal[open]{animation:toastin .16s ease both}
dialog.modal::backdrop{background:rgba(3,8,12,.55);backdrop-filter:blur(2px)}
.mbody{padding:var(--s5) var(--s5) var(--s3)}.mbody h2{margin:0 0 var(--s2);font-size:18px;line-height:1.3}.mbody p{margin:0 0 var(--s2);color:var(--muted)}
.mfoot{display:flex;justify-content:flex-end;gap:var(--s2);padding:var(--s3) var(--s5) var(--s4)}.mfoot button{min-width:88px;min-height:40px}
@media (min-width:901px){#toasts{left:auto;right:var(--s5);transform:none}}

/* ---- graph ---- */
.gl{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:var(--s4);align-items:start}
.gleft{display:flex;flex-direction:column;gap:10px;min-width:0}
.graphwrap{position:relative;height:calc(100vh - 340px);min-height:360px;border:1px solid var(--line);border-radius:var(--r);background:var(--stage);overflow:hidden}
.graphwrap::before{content:"";position:absolute;inset:0;pointer-events:none;background-image:linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:44px 44px}
#cv{position:relative;display:block;width:100%;height:100%;touch-action:none;cursor:grab}#cv.grabbing{cursor:grabbing}#cv.pointer{cursor:pointer}
.gstate{position:absolute;inset:0;display:grid;place-content:center;gap:var(--s2);justify-items:center;text-align:center;padding:var(--s5);color:var(--muted);pointer-events:none}
.gstate b{color:var(--ink)}.gstate.on-top{pointer-events:auto}
.hint{position:absolute;left:var(--s3);bottom:10px;font:11px var(--mono);color:var(--muted);pointer-events:none}
.zoombtns{position:absolute;right:var(--s3);top:var(--s3);display:flex;flex-direction:column;gap:6px}
.zb{width:36px;height:36px;padding:0;min-height:0;background:var(--panel);font:16px/1 system-ui,sans-serif}
.toolbar{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s3);align-items:center}
.gsearch{width:190px;font-size:14px;padding:5px 10px}
.seg{display:inline-flex;padding:2px;border-radius:4px;background:var(--panel);border:1px solid var(--line)}
.segb{padding:2px 10px;min-height:28px;border-radius:3px;background:transparent;color:var(--muted);font-size:13.5px;border:0}
.segb:hover{color:var(--ink)}.segb.on,.gchip.on{background:var(--accent-soft);color:var(--accent)}
.legend{display:flex;flex-wrap:wrap;gap:6px;flex:1 1 100%;align-items:center}
.gchip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px 3px 8px;min-height:30px;border-radius:4px;font-size:13.5px;font-weight:500;background:var(--panel);color:var(--ink);border:1px solid var(--line)}
.gchip .k{font:12px var(--mono);color:var(--muted)}
.gchip.off{opacity:.45;text-decoration:line-through}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none}
.fc0{background:var(--c0)}.fc1{background:var(--c1)}.fc2{background:var(--c2)}.fc3{background:var(--c3)}.fc4{background:var(--c4)}.fc5{background:var(--c5)}.fc6{background:var(--c6)}.fcx{background:var(--cx)}
.dot.priv{background:transparent;box-shadow:inset 0 0 0 1.5px var(--muted);border:1px dashed var(--muted)}
.tally{margin-left:6px;color:var(--muted);font-size:13.5px}
.slider{display:flex;align-items:center;gap:var(--s3);padding:10px var(--s4);background:var(--panel);border:1px solid var(--line);border-radius:var(--r)}
input[type=range]{padding:0;border:0;background:none;flex:2;height:22px;min-width:0;min-height:0}
.readout{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--s3);min-width:0;flex:1.6}
.readout b{font:600 13px var(--mono);color:var(--accent);white-space:nowrap;font-variant-numeric:tabular-nums}
.readout span{font-size:13.5px;color:var(--muted);min-width:0;overflow-wrap:anywhere}
.notepanel{margin:0;max-height:calc(100vh - 120px);overflow:auto}
.note h3{margin:0 0 2px;font:600 16px var(--sans);letter-spacing:0;overflow-wrap:anywhere}
.note .path{font:12px var(--mono);color:var(--muted);margin:0 0 var(--s2);overflow-wrap:anywhere}
.note .desc{margin:0 0 var(--s3)}
.note h4{margin:var(--s4) 0 var(--s2);font:600 12.5px var(--mono);color:var(--muted)}
.note .chip .dot{width:7px;height:7px;vertical-align:0}
.note dl{display:grid;grid-template-columns:auto 1fr;gap:2px var(--s3);margin:0 0 var(--s3);font-size:13.5px}.note dt{color:var(--muted)}.note dd{margin:0}
.note .links{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 var(--s3)}
.note .links button{min-height:26px;padding:1px 8px;font:500 12.5px var(--mono);gap:5px}
.ev{display:flex;gap:var(--s2);padding:6px 0;border-top:1px solid var(--line);font-size:13.5px}.ev .t{font:12px var(--mono);color:var(--muted);white-space:nowrap;padding-top:1px}
.ev .t{flex:none;width:118px}.ev .who{flex:1;min-width:0;overflow-wrap:anywhere}.ev .src{display:block;color:var(--muted);font-size:13px}.ev.future{opacity:.4}

/* ---- account cards: identity, trust, one primary action, grouped secondary actions, Advanced collapsed ---- */
.ah{display:flex;align-items:flex-start;gap:var(--s2) var(--s3);flex-wrap:wrap}
.ah h3{margin:0;font:600 17px/1.3 var(--sans);letter-spacing:0;min-width:0;overflow-wrap:anywhere}.ah .sub{display:block;font:400 13px var(--sans);color:var(--muted)}
.ah .chips{margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.field{display:flex;align-items:center;gap:var(--s2) var(--s3);flex-wrap:wrap;margin:var(--s3) 0 0}
.field>.fl{flex:none;width:62px;font:500 12px var(--mono);color:var(--muted)}
.field>.small{flex:1 1 220px;min-width:0}
.acts{display:flex;gap:var(--s2);align-items:center;flex-wrap:wrap;margin-top:var(--s4);padding-top:var(--s3);border-top:1px solid var(--line)}.acts .sp{flex:1}
.adv{margin-top:var(--s3)}.adv>summary{margin:0;display:inline-block;padding:2px 0}.adv[open]>summary{margin-bottom:var(--s2)}
.arow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--s1) var(--s4);align-items:center;padding:var(--s3) 0;border-top:1px solid var(--line)}
.arow .al{min-width:0}.arow .al b{display:block;font-weight:600;font-size:14px}.arow .al span{display:block;color:var(--muted);font-size:13px;line-height:1.4}
.arow .seg{justify-self:end}
.seg.big .segb{min-height:32px;padding:3px 14px;font-weight:500}.segb:disabled{opacity:.4;cursor:not-allowed}
.sw{display:inline-flex;align-items:center;gap:var(--s3);margin:0;min-height:32px;color:var(--ink);font-size:14px;font-weight:500;cursor:pointer}
.sw input[type=checkbox]{position:relative;flex:none;display:block;margin:0;width:40px;height:24px;border:0;border-radius:12px;background:color-mix(in srgb,var(--muted) 45%,var(--panel));transition:background .15s}
.sw input[type=checkbox]::after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border:0;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.4);transform:none;transition:transform .15s}
.sw input[type=checkbox]:checked{background:var(--accent)}.sw input[type=checkbox]:checked::after{transform:translateX(16px)}
.sw input[type=checkbox]:hover{background:color-mix(in srgb,var(--muted) 60%,var(--panel))}.sw input[type=checkbox]:checked:hover{background:var(--accent);filter:brightness(1.08)}
.sw.between{display:flex;justify-content:space-between;width:100%}
/* dropdowns (A: listbox) and segmented controls (B) built over a hidden <select>, so the page code still reads select.value */
.sel{position:relative;display:block;min-width:200px;max-width:100%}.row>.sel{flex:0 1 260px}.row>.sel.grow{flex:1 1 220px}
.sel>select{display:none}
.sel .x-trig{width:100%;justify-content:space-between;gap:10px;text-align:left;min-height:42px;padding:5px 12px;background:var(--panel);font-weight:500}
.sel .x-trig:hover{border-color:var(--muted)}.sel .x-trig[aria-expanded=true]{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}.sel .x-trig:disabled{opacity:.5;cursor:not-allowed}
.x-cur{display:flex;flex-direction:column;min-width:0;line-height:1.25;overflow:hidden}.x-cur b,.x-main b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.x-cur small,.x-main small{font-size:12.5px;color:var(--muted);font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.x-chev{flex:none;width:10px;height:10px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg) translate(-2px,-2px);transition:transform .15s}
[aria-expanded=true]>.x-chev{transform:rotate(-135deg) translate(-2px,-2px);border-color:var(--accent)}
.x-panel{position:fixed;z-index:65;list-style:none;margin:0;padding:4px;max-height:280px;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
.x-panel:focus{outline:none}
.x-opt{display:flex;align-items:center;gap:10px;padding:6px 10px;border-radius:4px;cursor:pointer;min-height:44px}
.x-opt .x-main{display:flex;flex-direction:column;flex:1;min-width:0;line-height:1.25}
.x-opt.act{background:var(--accent-soft)}.x-opt[aria-selected=true] .x-main b{color:var(--accent)}
.x-opt[aria-disabled=true]{opacity:.45;cursor:not-allowed}
.x-tick{flex:none;width:16px;height:16px;color:var(--accent);opacity:0}.x-opt[aria-selected=true] .x-tick{opacity:1}
.x-av{flex:none;width:28px;height:28px;border-radius:50%;display:grid;place-content:center;font:600 12px var(--mono);background:var(--accent-soft);color:var(--accent)}
.sel .seg{display:flex;width:100%;padding:3px;gap:2px;border-radius:8px;background:var(--panel2)}.sel .seg .segb{flex:1;min-height:34px;border-radius:6px;font-weight:500}
.sel .seg .segb[aria-checked=true]{background:var(--panel);color:var(--accent);box-shadow:0 1px 3px rgba(0,0,0,.25),0 0 0 1px var(--line)}
.sel .seg .segb:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.sel.segsel{min-width:240px}
/* chips: a person picker, "who may assign to whom" */
.chipsx{display:flex;flex-wrap:wrap;gap:var(--s2);margin:0 0 var(--s3)}
.chipx{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:2px 6px 2px 12px;border-radius:999px;background:var(--panel2);border:1px solid var(--line);font-size:14px}
.chipx small{color:var(--muted);font-size:12.5px}
.chipx.any{background:var(--accent-soft);border-color:var(--accent);color:var(--accent);font-weight:500}
.chipx button{min-height:0;width:22px;height:22px;padding:0;border:0;background:transparent;color:var(--muted);border-radius:50%;font-size:16px;line-height:1}.chipx button:hover{background:var(--line);color:var(--ink)}
/* a small "?" that explains in one short line (uses the tooltip box) */
.qmark{display:inline-grid;place-content:center;width:22px;height:22px;min-height:0;padding:0;border-radius:50%;background:var(--panel2);color:var(--muted);font:600 12.5px var(--mono);cursor:help}
.statusline{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3)}.statusline .grow{flex:1 1 200px}
/* Add an account: numbered steps */
.stp{display:grid;grid-template-columns:28px minmax(0,1fr);gap:0 var(--s3);padding:var(--s4) 0;border-top:1px solid var(--line)}.stp:first-child{border-top:0;padding-top:0}
.stp>.num{width:24px;height:24px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font:600 12px/24px var(--mono);text-align:center}
.stp .sh{font-weight:600;font-size:15px;line-height:24px}.stp .sd{margin:0 0 var(--s3);color:var(--muted);font-size:13.5px}
.stp .sb>*:first-child{margin-top:0}
.tchoice{display:grid;grid-template-columns:20px minmax(0,1fr);gap:2px var(--s3);align-items:start;margin:0;padding:var(--s2) var(--s3);border-radius:var(--r);color:var(--ink);cursor:pointer}
.tchoice:hover{background:var(--panel2)}.tchoice input{margin:2px 0 0}.tchoice:has(input:checked){background:var(--accent-soft)}.tchoice:has(input:disabled){opacity:.55;cursor:not-allowed}
.tchoice .tb{display:flex;align-items:center;gap:var(--s2);font-weight:600}.tchoice .small{display:block}
/* a panel that opens under a card (Connect, Set up wakes): titled, closable */
.panel{position:relative;margin-top:var(--s3);padding:var(--s3) var(--s4) var(--s4);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:var(--r);background:var(--panel2)}
.panel>.ph{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--s3);margin-bottom:var(--s2)}.panel>.ph b{font-size:15px;overflow-wrap:anywhere}.panel>.ph .sub{display:block;font-size:13px;color:var(--muted);font-weight:400}
.xbtn{flex:none;width:32px;height:32px;min-height:0;padding:0;border:0;background:transparent;color:var(--muted);font-size:22px;line-height:1;border-radius:4px}.xbtn:hover{background:var(--line);color:var(--ink)}
.copyrow{display:flex;gap:var(--s2);align-items:stretch;margin:var(--s2) 0}.copyrow .mono{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--line);border-radius:5px;background:var(--panel);display:flex;align-items:center}
.panel .state{display:flex;align-items:center;gap:var(--s2);font-size:13px;color:var(--muted);margin-top:var(--s2)}.panel .state::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--warn);animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{50%{opacity:.35}}
ol.steps.n{list-style:none;counter-reset:s;margin:var(--s2) 0;padding:0}ol.steps.n li{counter-increment:s;position:relative;padding:3px 0 3px 30px;margin:0}
ol.steps.n li::before{content:counter(s);position:absolute;left:0;top:4px;width:20px;height:20px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font:600 11.5px/20px var(--mono);text-align:center}
.wakelist{margin-top:var(--s3)}.wakelist .row{padding:6px 0;border-top:1px solid var(--line)}
/* choices: pills for yes/no and quick labels, cards for the three trust levels */
.pills{display:flex;flex-wrap:wrap;gap:var(--s2)}
.pill{position:relative;display:inline-flex;align-items:center;margin:0;padding:5px 14px;min-height:34px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:var(--ink);cursor:pointer;font-size:14px;font-weight:500}
.pill:hover{border-color:var(--muted)}.pill input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.pill:has(input:checked){border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}.pill:has(input:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
button.pill{font:inherit;font-weight:500;font-size:14px}
.fieldset{margin:var(--s4) 0 0}.fieldset>.fl{display:block;margin:0 0 var(--s2);font-size:14px;font-weight:500;color:var(--muted)}
/* plain-word help: a dotted word that explains itself (hover, focus or tap), and a "What these words mean" list */
.tip{border-bottom:1px dotted var(--muted);cursor:help;text-decoration:none}.tip:focus-visible{outline-offset:1px}
#tipbox{position:fixed;z-index:70;max-width:min(270px,calc(100vw - 24px));padding:8px 11px;border-radius:5px;background:var(--panel);color:var(--ink);border:1px solid var(--line);box-shadow:var(--shadow);font:400 13px/1.45 var(--sans);pointer-events:none}
.gloss{margin-top:var(--s3)}.gloss dl{margin:var(--s2) 0 0;display:grid;grid-template-columns:auto 1fr;gap:var(--s2) var(--s4);font-size:14px}.gloss dt{font-weight:600;white-space:nowrap}.gloss dd{margin:0;color:var(--muted)}
/* long text: a readable measure, real paragraphs, code blocks, [[links]] as links */
.prose{max-width:70ch;line-height:1.65;overflow-wrap:anywhere}
.prose p{margin:0 0 .85em;white-space:pre-wrap}.prose p:last-child{margin-bottom:0}
.prose pre.code{margin:.9em 0;padding:10px 12px;font:12.5px/1.55 var(--mono);white-space:pre;overflow-wrap:normal;overflow-x:auto;background:var(--panel2);border:1px solid var(--line);border-radius:5px;tab-size:2}
.prose code{font:.88em var(--mono);padding:1px 5px;background:var(--panel2);border:1px solid var(--line);border-radius:3px}
.prose pre.code code{padding:0;border:0;background:none;font-size:inherit}
.prose a,.wl{color:var(--accent);text-decoration:underline;text-decoration-style:dotted;text-decoration-thickness:1.5px;text-underline-offset:3px}.prose a:hover,.wl:hover{text-decoration-style:solid}
.wl.dead{color:var(--muted);text-decoration-style:dashed;cursor:default}
.note .prose{font-size:14px;line-height:1.6;max-width:none}
.msg>.prose{margin-top:var(--s1);font-size:15px}
.thread .msg{padding:var(--s4) 0}.thread .msg .meta{margin-bottom:var(--s1)}


/* ---- mail status, held mail ---- */
.kvs{display:grid;gap:0}.kv{display:grid;grid-template-columns:minmax(0,220px) 1fr;gap:var(--s3);align-items:center;padding:9px 0;border-top:1px solid var(--line)}.kv:first-child{border-top:0;padding-top:0}.kv .k{color:var(--muted);font-size:14px}.kv .v{min-width:0;overflow-wrap:anywhere}
.qmsg{border:1px solid var(--line);border-left:3px solid var(--warn);border-radius:var(--r);padding:var(--s3) var(--s4);margin:var(--s3) 0;background:var(--panel2)}
.qhead{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3)}.qfrom{font:600 15px var(--mono);overflow-wrap:anywhere}
.qsub{font-weight:600;font-size:16px;margin:var(--s1) 0 var(--s2);overflow-wrap:anywhere}
.qcodes{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);margin:var(--s2) 0}.qcode{display:inline-flex;align-items:center;gap:var(--s2);padding:4px 6px 4px 12px;border:1px solid var(--accent);border-radius:var(--r);background:var(--accent-soft)}.qcode b{font:700 20px var(--mono);letter-spacing:.08em;color:var(--accent)}
.qbody{font-size:16px;line-height:1.6;padding:var(--s3);border:1px solid var(--line);border-radius:5px;background:var(--panel);white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto}
.qbody mark{background:var(--accent-soft);color:var(--accent);font:700 1em var(--mono);padding:0 3px;border-radius:3px}

/* ---- warnings ---- */
.wbar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);margin:0 0 var(--s3)}
.witem .whead{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin-bottom:2px}.witem.acked{opacity:.6;border-left-color:var(--line)}
.why{margin-top:var(--s2);padding-top:var(--s2);border-top:1px solid var(--line);line-height:1.5}.why b{color:var(--ink)}

.linkbtn{display:inline;min-height:0;padding:0;border:0;background:none;color:var(--accent);font:500 13.5px var(--sans);text-decoration:underline;text-underline-offset:3px;cursor:pointer}.linkbtn:hover{filter:brightness(1.15)}

/* ---- tablet and phone ---- */
@media (max-width:900px){
  .gl{display:block}.notepanel{margin-top:var(--s4);max-height:none}.gsearch{width:100%}.grid2{grid-template-columns:1fr}
  .graphwrap{height:62vh}
}
@media (max-width:600px){
  .tablewrap{margin:0;overflow:visible}
  .tablewrap table,.tablewrap tbody,.tablewrap tr,.tablewrap td{display:block;width:100%}
  .tablewrap tr:has(th){display:none}
  .tablewrap tr{border-top:1px solid var(--line);padding:var(--s2) 0}
  .tablewrap tr:nth-child(2){border-top:0}
  .tablewrap td,.tablewrap td:first-child,.tablewrap td:last-child{border:0;padding:3px 0}
  .tablewrap td[data-l]:not(:first-child)::before{content:attr(data-l);display:block;font:500 11.5px var(--mono);color:var(--muted)}
  .tablewrap td:empty{display:none}
  td.act{text-align:left}
  tr:not(:first-child):hover td{background:none}
  .graphwrap{height:56vh;min-height:300px}
  .slider{flex-wrap:wrap}.slider input[type=range]{flex:1 1 60%}.readout{flex:1 1 100%;order:3}
  .row>:where(input:not([type=checkbox]):not([type=radio]),.sel){flex:1 1 140px;min-width:0}
  .row>.grow,.row>input[type=file],.row>input[type=datetime-local]{flex:1 1 100%;min-width:0}
  .codes{columns:1}
  .kv{grid-template-columns:1fr;gap:2px}
  .arow{grid-template-columns:1fr}.arow .seg{justify-self:start}.seg.big{display:flex}.seg.big .segb{flex:1}.field>.fl{width:100%}
  .acts>button:not(.sp){flex:1 1 auto}.gloss dl{grid-template-columns:1fr;gap:0}.gloss dd{margin-bottom:var(--s2)}
  .mfoot{flex-direction:column-reverse}.mfoot button{width:100%}
}
/* Ideas archive */
.ideas-layout{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(0,1fr);gap:var(--s4);align-items:start}
.ideas-main,.ideas-aside{min-width:0}
.ideas-card{overflow-wrap:anywhere}
.ideas-card>h2:first-child{font-family:var(--sans);font-size:15px}
.ideas-card>h2:first-child::before{display:none}
.ideas-card summary{font-weight:600}
.ideas-card summary:hover{color:var(--accent)}
.ideas-access h2{margin:0}
.ideas-access>details,.ideas-card>details{border-top:1px solid var(--line);margin-top:var(--s3);padding-top:var(--s3)}
.ideas-between{display:flex;justify-content:space-between;align-items:center;gap:var(--s3);flex-wrap:wrap}
.ideas-between>*:first-child{flex:1 1 300px}
.ideas-between p{margin-bottom:0}
.ideas-grant{padding:var(--s3) 0;border-bottom:1px solid var(--line)}
.ideas-grant:last-child{border:0;padding-bottom:0}
.ideas-grant fieldset{padding:0;margin:var(--s2) 0 0;border:0;display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3)}
.ideas-grant label,.ideas-form label:has(input[type=checkbox]){color:var(--ink);font-size:14px}
.ideas-form{display:grid;gap:var(--s2);margin-top:var(--s2)}
.ideas-form label{display:block;margin:0}
.ideas-form button[type=submit]{justify-self:start}
.ideas-form p{margin:0}
.ideas-search-fields{display:grid;grid-template-columns:minmax(145px,auto) minmax(0,1fr);gap:var(--s3)}
.ideas-search-fields select{width:100%}
.ideas-query-row{display:flex;gap:var(--s2)}
.ideas-query-row input{flex:1 1 0%;width:0}
.ideas-results-list,.ideas-timeline,.ideas-flat-list{list-style:none;margin:var(--s2) 0;padding:0}
.ideas-result{display:grid;justify-items:start;gap:var(--s1);text-align:left;width:100%;padding:var(--s3);white-space:normal;font-weight:400;border:1px solid var(--line);background:var(--panel2)}
.ideas-result:hover{border-color:var(--accent)}
.ideas-result-title{font-weight:650;font-size:15px}
.ideas-results-list li+li{margin-top:var(--s2)}
.ideas-preview-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--muted);font-size:13.5px}
.ideas-detail-head h2{font-size:21px;margin:var(--s2) 0}
.ideas-text{white-space:pre-wrap}
.ideas-item,.ideas-timeline li{padding:var(--s3) 0;border-bottom:1px solid var(--line)}
.ideas-item:last-child,.ideas-timeline li:last-child{border-bottom:0}
.ideas-timeline li:first-child,.ideas-item:first-child{padding-top:var(--s2)}
.ideas-disclosure{margin-bottom:var(--s3)}
.ideas-disclosure>summary{font-size:15px}
.ideas-provenance{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--s1) var(--s3);font-size:13px;margin:var(--s2) 0}
.ideas-provenance dt{color:var(--muted)}
.ideas-provenance dd{margin:0}
.ideas-pager{margin-top:var(--s3)}
.ideas-import-error{color:var(--bad)}
.ideas-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.ideas-layout [hidden]{display:none}
@media (max-width:760px){.ideas-layout{grid-template-columns:minmax(0,1fr)}.ideas-aside{display:grid;gap:0}.ideas-search-fields{grid-template-columns:minmax(0,1fr)}}
/* Dashboard surfaces and controls */
#view :where(input:not([type=radio],[type=checkbox],[type=range]),textarea,select,.sel .x-trig):not(:hover,:focus,:disabled,[aria-expanded=true]){
  background:var(--bg);border-color:color-mix(in srgb,var(--muted) 28%,var(--line))
}
input[type=file]::file-selector-button{font:500 13px var(--sans);color:var(--ink);background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:5px 10px;margin-right:10px;cursor:pointer}
#view .home-warning-empty{align-items:center}
#view .home-help>summary{cursor:pointer}
#view .home-card{overflow-wrap:anywhere}
#view .home-warnings .grow{min-width:0}
#view .home-warnings .witem{margin-bottom:10px}
#view .home-warnings .witem:last-of-type{margin-bottom:0}
#view .card.s2x,#view .acct{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:clamp(16px,2vw,24px);margin:0 0 18px;box-shadow:0 2px 4px #00000005}
#view .card.s2x>h2:first-child,.ah h3{font-size:18px;letter-spacing:-.025em;font-weight:640}
#view .s2x>.well{padding:0;border:none;border-radius:0;overflow:visible}
#view .s2x>.desc{max-width:84ch;margin-top:6px;line-height:1.6}
#view .s2x>h2:first-child+.well{margin-top:16px}
#view .well>.tablewrap{margin:0}
#view .well>.tablewrap:has(table){border:1px solid var(--line);border-radius:9px}
#view .card:not(.s2x)>h2:first-child{background:none;font:620 16px var(--sans);letter-spacing:-.02em;padding-block:15px}
#view .card>h2:first-child::before,.empty:has(.glyph)::before{display:none}
#view .card h3:not(.ah h3){font:600 15px var(--sans);letter-spacing:-.01em}
#view .empty:has(.glyph){display:grid;grid-template-columns:auto 1fr;gap:2px 14px;align-items:center;justify-items:start;text-align:left;padding:16px;background:var(--panel2);border-radius:9px;font-size:14px;overflow-wrap:anywhere}
.empty>.glyph,.gstate>.glyph,.ah>.glyph{width:42px;height:42px;padding:10px;border-radius:12px;background:var(--accent-soft);color:var(--accent);grid-row:span 2}
#view[data-page=threads] .empty,#view[data-page=docs] .empty{display:flex;align-items:center;text-align:center;padding:48px 14px;margin-top:18px;gap:6px}
#view[data-page=threads] .empty b,#view[data-page=docs] .empty b{font-size:17px;margin-top:8px}
#view .banner{padding:13px 16px;margin-bottom:20px;font-size:14px;border-width:1px;border-radius:10px}
#view .banner.warn{border-color:color-mix(in srgb,var(--warn) 26%,transparent)}
#view .banner a{color:inherit;font-weight:600}
#view .ah{padding-bottom:16px;border-bottom:1px solid var(--line);align-items:center}
#view .field{margin-top:16px}
#view .field>.fl,th{font:550 13px var(--sans)}
#view .chip{border-radius:6px;font:500 12px/1.8 var(--sans)}
#view .acts{padding-top:16px}
#view .seg{border-radius:9px;background:var(--panel2)}
#view .segb{border-radius:6px}
#view .graphwrap{background:var(--panel)}
#view .graphwrap::before{background:radial-gradient(var(--line) 1px,transparent 1.3px) 0 0/20px 20px}
.gstate>.glyph{width:62px;height:62px;padding:16px;border-radius:18px;margin-bottom:8px}
.gstate b{font-size:18px}
#view .ideas-layout .card{padding:18px}
#view .ideas-layout .card>h2:first-child{margin:-18px -18px 16px;padding-inline:18px}
#view .ideas-access{padding:20px}
@media(min-width:601px){
  th{background:var(--panel2);padding-block:12px}td{padding-block:14px}
  #view .s2x>.well>.tablewrap td:first-child{padding-left:16px}
}
@media(min-width:1150px){
  #view[data-page=approvals] #vb{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
  #view[data-page=approvals] #vb>.card{margin:0;min-width:0}
  #view[data-page=approvals] .s2x:has(table,.card,button){grid-column:1/-1}
  #view[data-page=approvals] .s2x{display:flex;flex-direction:column}
  #view[data-page=approvals] .s2x>.well{margin-top:auto;padding-top:12px}
}
@media(max-width:600px){
  #view .well>.tablewrap:has(table){border:0}
  #view .empty:has(.glyph){display:flex;align-items:flex-start}
  #view .sel.segsel{min-width:0}
}

/* Home */
#view .home-metrics {
  display:grid;
  grid-template-columns:repeat(4,minmax(0,1fr));
  gap:16px;
  margin-bottom:20px;
}
#view :is(.home-card,.home-metric) {
  min-width:0;
  background:var(--panel);
  border:1px solid var(--line);
  border-radius:var(--r);
  box-shadow:0 1px 2px rgba(15,23,42,.04);
}
#view .home-metric {
  display:flex;
  flex-direction:column;
  align-items:flex-start;
  padding:17px 18px;
  color:var(--ink);
  text-decoration:none;
  transition:border-color .15s, box-shadow .15s;
}
#view .home-metric:hover {
  border-color:var(--accent);
  box-shadow:0 0 0 2px var(--accent-soft);
}
#view .home-metric-top {
  display:flex;
  align-items:flex-start;
  justify-content:space-between;
  width:100%;
}
#view .home-metric-arrow {
  display:grid;
  place-items:center;
  width:24px;
  height:24px;
  color:var(--muted);
}
#view .home-metric:hover .home-metric-arrow {color:var(--accent)}
#view .home-metric-arrow svg {width:15px;height:15px}
#view .home-icon {
  display:grid;
  place-items:center;
  width:38px;
  height:38px;
  flex:none;
  border-radius:9px;
  background:var(--accent-soft);
  color:var(--accent);
}
#view .home-tasks {
  background:var(--ok-bg);
  color:var(--ok);
}
#view :is(.home-approvals,.home-warnings-icon) {
  background:var(--warn-bg);
  color:var(--warn);
}
#view .home-mail {
  background:var(--info-bg);
  color:var(--info);
}
#view .home-metric-value {
  margin-top:12px;
  font-size:31px;
  font-weight:700;
  line-height:1.14;
  font-variant-numeric:tabular-nums;
  letter-spacing:-.04em;
}
#view[data-page=home] .needs-attention .home-metric-value {color:var(--warn)}
#view .home-metric-label {
  margin-top:4px;
  color:var(--muted);
  font-size:13px;
  font-weight:500;
}
#view .home-columns {
  display:grid;
  gap:20px;
  align-items:start;
}
#view .home-columns.has-setup {
  grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);
}
#view .home-side {
  display:grid;
  grid-template-columns:minmax(0,1fr);
  gap:16px;
  min-width:0;
}
#view .home-columns:not(.has-setup) .home-side {
  grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);
  align-items:start;
}
#view .home-card {padding:20px}
#view .home-card-head {
  display:flex;
  min-height:34px;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  margin-bottom:14px;
}
#view .home-warnings .home-card-head {justify-content:flex-start}
#view .home-card-head h2 {
  margin:0;
  font-size:17px;
  font-weight:650;
  line-height:1.3;
  letter-spacing:-.01em;
}
#view :is(.home-spark,.home-warnings-icon) {
  width:32px;
  height:32px;
  border-radius:8px;
}
#view :is(.home-spark,.home-warnings-icon) svg {width:17px;height:17px}
#view .home-progress {
  display:grid;
  gap:7px;
  margin-bottom:14px;
  color:var(--muted);
  font-size:13px;
  font-weight:500;
}
#view .home-progress progress {
  display:block;
  appearance:none;
  width:100%;
  height:6px;
  overflow:hidden;
  border:0;
  border-radius:999px;
  color:var(--accent);
  background:var(--line);
}
#view .home-progress progress::-webkit-progress-bar {background:var(--line)}
#view .home-progress progress::-webkit-progress-value {background:var(--accent);border-radius:999px}
#view .home-progress progress::-moz-progress-bar {background:var(--accent);border-radius:999px}
#view .home-steps {list-style:none;margin:0;padding:0}
#view .home-steps li {
  display:flex;
  align-items:flex-start;
  gap:10px;
  padding:9px 0;
  border-bottom:1px solid var(--line);
}
#view .home-steps li:last-child {padding-bottom:0;border-bottom:0}
#view .home-status {
  display:grid;
  place-items:center;
  flex:none;
  width:19px;
  height:19px;
  margin-top:2px;
  border:1px solid color-mix(in srgb,var(--muted) 55%,var(--line));
  border-radius:50%;
}
#view .home-status.is-done {
  border-color:transparent;
  background:var(--ok-bg);
  color:var(--ok);
}
#view .home-status svg {width:13px;height:13px}
#view .home-step {min-width:0;font-size:13px}
#view .home-step>div {display:flex;align-items:center;flex-wrap:wrap;gap:6px}
#view .home-step b {font-size:14px;font-weight:600}
#view .home-step a {display:inline-block;margin-top:2px;text-decoration:none}
#view .home-step a:hover {text-decoration:underline}
#view .home-optional {
  padding:1px 6px;
  border-radius:5px;
  background:var(--panel2);
  color:var(--muted);
  font-size:11px;
  line-height:1.4;
}
#view .home-warnings .wbar {
  gap:8px 12px;
  margin:14px 0;
}
.home-warning-empty+.wbar .sw{width:100%;justify-content:space-between}
#view .home-warnings .wbar:last-child{margin-bottom:0}
#view .home-warnings .wbar .small {font-size:13px}
#view .home-warnings .wbar .sw {flex-wrap:nowrap}
#view .home-warnings>p:last-child {margin-bottom:0}
#view .home-warning-empty {
  display:flex;
  align-items:flex-start;
  gap:10px;
  padding:12px;
  background:var(--panel2);
  border:1px solid var(--line);
  border-radius:8px;
  font-size:13px;
}
#view .home-warning-empty p {margin:2px 0 0;color:var(--muted)}
#view .home-help {padding-block:14px}
#view .home-help>summary {
  display:flex;
  align-items:center;
  gap:10px;
  margin:0;
  color:var(--ink);
  font-weight:600;
  list-style:none;
}
#view .home-help>summary::-webkit-details-marker {display:none}
#view .home-help>summary::after {
  content:"";
  width:7px;
  height:7px;
  margin-left:auto;
  margin-right:4px;
  border-right:1.5px solid var(--muted);
  border-bottom:1.5px solid var(--muted);
  transform:rotate(45deg);
}
#view .home-help[open]>summary::after {transform:rotate(225deg)}
#view .home-help-body {margin-top:12px;border-top:1px solid var(--line)}
#view .home-help-body p {margin:10px 0}
#view .home-help-body p:last-child {margin-bottom:0}
#view .home-help-body pre {max-height:220px;overflow:auto;overflow-wrap:anywhere}
@media (max-width:900px) {
  #view .home-metrics {grid-template-columns:repeat(2,minmax(0,1fr))}
  #view .home-columns.has-setup,
  #view .home-columns:not(.has-setup) .home-side {grid-template-columns:minmax(0,1fr)}
}
@media (max-width:480px) {
  #view .home-metrics {gap:10px;margin-bottom:14px}
  #view :is(.home-metric,.home-card) {padding:13px}
  #view .home-columns,
  #view .home-side {gap:12px}
  #view .home-metric-value {font-size:26px}
}

@media (prefers-reduced-motion:reduce){#view>*,.skeleton,.toast,dialog.modal[open]{animation:none}.toast.out,button{transition:none}}
`;
